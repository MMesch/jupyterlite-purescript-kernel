{-# LANGUAGE ForeignFunctionInterface #-}
{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE TupleSections #-}

-- Parts of this module (the command handlers, rebuild/make helpers, the input parser) are
-- adapted from PureScript's src/Language/PureScript/Interactive.hs and Interactive/Parser.hs
-- (purescript v0.15.17):
--   Copyright (c) 2013-17 Phil Freeman, (c) 2014-2017 Gary Burgess, and other contributors
--   BSD-3-Clause, see ../LICENSE.purescript
--
-- | purs-repl-core: the PureScript REPL (purs repl's Language.PureScript.Interactive) as a wasm
-- "reactor" for the browser. The instance stays alive between calls, so loaded externs and the
-- REPL state are kept in memory and each input only compiles the temporary module.
--
-- Protocol: the host writes a JSON request to repl/request.json in the WASI file system, calls
-- the exported repl_step, and reads repl/response.json.
--
--   {"cmd":"load", "files":[...]}       parse + make the given modules (after installs; build time)
--                                       response "modules": loaded modules in dependency order
--   {"cmd":"loadExterns", "modules":[...]}
--                                       load precompiled modules from their externs only, in the
--                                       given (dependency) order: a fast startup, no make
--   {"cmd":"input", "text":"...", "file":"cells/cell-3.purs"|null, "deps":bool}
--                                       a REPL input (imports, declarations, an expression,
--                                       :type/:kind/:browse/:show/:clear/:print ...); "file"
--                                       names it in source positions (errors, source maps);
--                                       "deps": also return its dependency analysis (Deps.hs)
--   {"cmd":"analyze", "text":"...", "file":...}
--                                       only parse and analyse an input (no compile, no state)
--   {"cmd":"forget", "names":[...]}     drop the declarations defining these names
--   {"cmd":"complete", "text":"..."}    completions for the end of text (purs repl's completer):
--                                       {"completions":{"start":n, "matches":[...]}}
--   {"cmd":"module", "file":"...", "foreign":"..."|null}
--                                       compile a whole module (a notebook "module cell")
--
-- Response: {"ok":bool, "output":"...", "errors":"..."|null, "js":{module:{file:text}}|null,
--            "main":"$main"|null, "deps":{defines, uses, imports, instances, effectful}|null}
module Main (main) where

import Prelude

import Control.Exception (SomeException, displayException, try)
import Control.Monad (forM)
import Data.Aeson ((.:), (.:?), (.=))
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as A
import Data.ByteString.Lazy qualified as BL
import Data.IORef (IORef, newIORef, readIORef, writeIORef)
import Data.Bifunctor (bimap)
import Data.Char (isAlphaNum)
import Data.List (nub)
import Data.List (foldl', sort)
import Data.List.NonEmpty qualified as NE
import Data.Map qualified as M
import Data.Maybe (fromMaybe, mapMaybe)
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Control.Monad.Trans.State.Strict (StateT, runStateT)
import Control.Monad.Trans.Except (ExceptT, runExceptT)
import Control.Monad.Writer.Strict (Writer, runWriter)
import Language.PureScript qualified as P
import Language.PureScript.CST qualified as CST
import Language.PureScript.CST.Monad qualified as CSTM
import Language.PureScript.Constants.Prim qualified as C
import Language.PureScript.Interactive.Completion (completion')
import Language.PureScript.Interactive.Message (helpMessage)
import Language.PureScript.Interactive.Module (createTemporaryModule, createTemporaryModuleForImports, createTemporaryModuleForKind, modulesDir)
import Language.PureScript.Interactive.Parser (parseCommand)
import Language.PureScript.Interactive.Printer (printModuleSignatures)
import Language.PureScript.Interactive.Types

import Deps (Analysis, analyze, isEffectful, nameOf, nameText)
import System.Directory (doesFileExist)
import System.FilePath ((</>))
import System.Console.Haskeline.Completion (Completion(..))
import Control.Monad.Trans.Reader (runReaderT)
import System.IO.Unsafe (unsafePerformIO)
import System.IO.UTF8 (readUTF8FileT, readUTF8FilesT)

main :: IO ()
main = pure ()

foreign export ccall repl_step :: IO ()

{-# NOINLINE stateRef #-}
stateRef :: IORef PSCiState
stateRef = unsafePerformIO (newIORef initialPSCiState)

data Response = Response
  { rOk :: Bool
  , rOutput :: [String]
  , rErrors :: Maybe String
  , rJs :: Maybe (M.Map Text (M.Map Text Text))
  , rMain :: Maybe Text
  , rDeps :: Maybe Analysis
  -- | an expression's value is an Effect/Aff (known after compiling)
  , rEffectful :: Bool
  -- | completions: start of the word in the text, and the candidates
  , rCompletions :: Maybe (Int, [String])
  -- | modules loaded by "load", in dependency order
  , rModules :: Maybe [Text]
  }

ok :: Response
ok = Response True [] Nothing Nothing Nothing Nothing False Nothing Nothing

failed :: String -> Response
failed e = Response False [] (Just e) Nothing Nothing Nothing False Nothing Nothing

instance A.ToJSON Response where
  toJSON r = A.object
    [ "ok" .= rOk r, "output" .= concat (rOutput r), "errors" .= rErrors r
    , "js" .= rJs r, "main" .= rMain r
    , "deps" .= fmap (\a -> case A.toJSON a of
        A.Object o -> A.Object (o <> ("effectful" A..= rEffectful r))
        v -> v) (rDeps r)
    , "completions" .= fmap (\(start, ms) -> A.object ["start" .= start, "matches" .= ms]) (rCompletions r)
    , "modules" .= rModules r ]

repl_step :: IO ()
repl_step = do
  res <- try $ do
    req <- A.eitherDecode <$> BL.readFile "repl/request.json"
    case req of
      Left e -> pure (failed ("bad request: " <> e))
      Right v -> either (pure . failed) id (A.parseEither request v)
  let response = either (\e -> failed ("internal error: " <> displayException (e :: SomeException))) id res
  BL.writeFile "repl/response.json" (A.encode response)

request :: A.Value -> A.Parser (IO Response)
request = A.withObject "request" $ \o -> do
  cmd <- o .: "cmd"
  case cmd :: Text of
    "load" -> loadModules <$> o .: "files"
    "loadExterns" -> loadExterns <$> o .: "modules"
    "input" -> runInput <$> (fromMaybe "" <$> o .:? "file") <*> (fromMaybe False <$> o .:? "deps") <*> o .: "text"
    "analyze" -> analyzeInput <$> (fromMaybe "" <$> o .:? "file") <*> o .: "text"
    "forget" -> forget <$> o .: "names"
    "complete" -> complete <$> o .: "text"
    "module" -> compileModule <$> o .: "file" <*> o .:? "foreign"
    _ -> fail ("unknown cmd " <> T.unpack cmd)

errorsText :: P.MultipleErrors -> String
errorsText = P.prettyPrintMultipleErrors P.defaultPPEOptions

runMake :: P.Make a -> IO (Either P.MultipleErrors a)
runMake mk = fst <$> P.runMake options mk
  where
  -- source maps for the browser's devtools and for mapping runtime errors back to cells
  options = P.defaultOptions { P.optionsCodegenTargets = S.fromList [P.JS, P.JSSourceMap] }

-- | Make actions writing to modulesDir; foreign modules from the given map.
actions :: M.Map P.ModuleName (Either P.RebuildPolicy FilePath) -> M.Map P.ModuleName FilePath -> P.MakeActions P.Make
actions filePathMap foreigns =
  (P.buildMakeActions modulesDir filePathMap foreigns False) { P.progress = const (pure ()) }

-- | Parse and make modules (cached output in modulesDir is reused), replacing the loaded set.
-- Modules compiled from module cells stay loaded unless a file defines the same module.
loadModules :: [FilePath] -> IO Response
loadModules files = do
  contents <- readUTF8FilesT files
  case CST.parseModulesFromFiles id contents :: Either P.MultipleErrors [(FilePath, CST.PartialResult P.Module)] of
    Left errs -> pure (failed (errorsText errs))
    Right parsed -> do
      let filePathMap = M.fromList [ (P.getModuleName (CST.resPartial pm), Right fp) | (fp, pm) <- parsed ]
      fs <- P.inferForeignModules filePathMap
      r <- runMake (P.make (actions filePathMap fs) (map snd parsed))
      case r of
        Left errs -> pure (failed (errorsText errs))
        Right externs -> do
          -- make returns externs in build order: pair them with their modules by name
          let byName = M.fromList [ (P.getModuleName (CST.resPartial pm), pm) | (_, pm) <- parsed ]
              loaded = [ (CST.resPartial pm, e) | e <- externs, Just pm <- [M.lookup (P.efModuleName e) byName] ]
          st <- readIORef stateRef
          let names = M.keysSet byName
              kept = filter (\(m, _) -> P.getModuleName m `S.notMember` names) (psciLoadedExterns st)
          writeIORef stateRef (updateLoadedExterns (const (loaded ++ kept)) st)
          pure ok { rOutput = ["loaded " <> show (length externs) <> " modules\n"]
                  , rModules = Just (map (P.runModuleName . P.efModuleName) externs) }

-- | Load precompiled modules from their externs alone (no parsing, no make), in the given
-- dependency order. The REPL needs a module's AST only for its name (completion, :browse), so it
-- gets a stub. Fails if an externs file is missing or from another compiler version.
loadExterns :: [Text] -> IO Response
loadExterns names = do
  r <- runMake $ forM names $ \name -> do
    ext <- P.readExternsFile (modulesDir </> T.unpack name </> P.externsFileName)
    pure (name, ext)
  case r of
    Left errs -> pure (failed (errorsText errs))
    Right found -> case [ n | (n, Nothing) <- found ] of
      missing@(_ : _) -> pure (failed ("no usable externs for " <> T.unpack (T.intercalate ", " missing)))
      [] -> do
        let stub n = P.Module P.nullSourceSpan [] (P.ModuleName n) [] Nothing
        st <- readIORef stateRef
        let loaded = [ (stub n, e) | (n, Just e) <- found ]
            names' = S.fromList names
            kept = filter (\(m, _) -> P.runModuleName (P.getModuleName m) `S.notMember` names') (psciLoadedExterns st)
        writeIORef stateRef (updateLoadedExterns (const (loaded ++ kept)) st)
        pure ok { rOutput = ["loaded " <> show (length loaded) <> " modules\n"] }

loadedExterns :: PSCiState -> [P.ExternsFile]
loadedExterns = map snd . psciLoadedExterns

-- | Rebuild one module against the loaded externs (purs repl's 'rebuild').
rebuild :: [P.ExternsFile] -> M.Map P.ModuleName FilePath -> P.Module -> P.Make (P.ExternsFile, P.Environment)
rebuild externs foreigns m = do
  ext <- P.rebuildModule (actions (M.singleton (P.getModuleName m) (Left P.RebuildAlways)) foreigns) externs m
  pure (ext, foldl' (flip P.applyExternsFileToEnvironment) P.initEnvironment (externs ++ [ext]))

-- | Emitted JS of a module in modulesDir.
emitted :: P.ModuleName -> IO (M.Map Text Text)
emitted mn = do
  let dir = modulesDir </> T.unpack (P.runModuleName mn)
  files <- forM ["index.js", "index.js.map", "foreign.js"] $ \f -> do
    exists <- doesFileExist (dir </> f)
    if exists then Just . (T.pack f,) <$> readUTF8FileT (dir </> f) else pure Nothing
  pure (M.fromList [ x | Just x <- files ])

-- | A whole module from a notebook cell, with an optional foreign JS file.
compileModule :: FilePath -> Maybe FilePath -> IO Response
compileModule file foreignFile = do
  text <- readUTF8FileT file
  case CST.parseFromFile file text of
    (_, Left errs) -> pure (failed (errorsText (CST.toMultipleErrors file errs)))
    (_, Right m) -> do
      st <- readIORef stateRef
      let mn = P.getModuleName m
          others = filter (\(m', _) -> P.getModuleName m' /= mn) (psciLoadedExterns st)
          foreigns = maybe M.empty (M.singleton mn) foreignFile
      r <- runMake (rebuild (map snd others) foreigns m)
      case r of
        Left errs -> pure (failed (errorsText errs))
        Right (ext, _) -> do
          writeIORef stateRef (updateLoadedExterns (const (others ++ [(m, ext)])) st)
          js <- emitted mn
          pure ok { rJs = Just (M.singleton (P.runModuleName mn) js) }

-- | Parse an input like purs repl's parseCommand, but with a file name for the source spans
-- (purs repl uses "" for all inputs, so source maps could not tell cells apart).
parseInput :: FilePath -> String -> Either String [Command]
parseInput _ text@(':' : _) = parseCommand text
parseInput file text =
  bimap (CST.prettyPrintError . NE.head) (mergeDecls . snd)
    . CST.runTokenParser (parseMany command <* CSTM.token CST.TokEof)
    . CST.lexTopLevel
    $ T.pack text
  where
  parseMany = CSTM.manyDelimited CST.TokLayoutStart CST.TokLayoutEnd CST.TokLayoutSep
  command = CSTM.oneOf $ NE.fromList
    [ (\(_, mn, declType, asQ) -> Import (mn, declType, asQ)) . CST.convertImportDecl file <$> CST.parseImportDeclP
    , Decls . CST.convertDeclaration file <$> CST.parseDeclP
    , Expression . CST.convertExpr file <$> CST.parseExprP
    ]
  -- consecutive declarations form one group (e.g. a signature and its equations)
  mergeDecls (Decls as : bs) = case mergeDecls bs of
    Decls bs' : cs' -> Decls (as <> bs') : cs'
    cs' -> Decls as : cs'
  mergeDecls (a : bs) = a : mergeDecls bs
  mergeDecls [] = []

-- | Dependency analysis only: parse, no compile, no state change.
analyzeInput :: FilePath -> String -> IO Response
analyzeInput file text = pure $ case parseInput file text of
  Left e -> failed e
  Right cmds -> ok { rDeps = Just (analyze cmds) }

-- | Drop the declarations that define these names (cells deleted from a reactive notebook).
forget :: [Text] -> IO Response
forget names = do
  st <- readIORef stateRef
  let gone d = maybe False ((`elem` names) . nameText) (nameOf d)
  writeIORef stateRef (updateLets (filter (not . gone)) st)
  pure ok

-- | Completions for the end of a line, with purs repl's completer (names in scope, modules,
-- types, directives).
complete :: String -> IO Response
complete text = do
  st <- readIORef stateRef
  (unused, cs) <- runReaderT (completion' (reverse text, "")) st
  -- purs repl's completer only knows loaded modules; add the notebook's own definitions
  let word = reverse (takeWhile (\c -> isAlphaNum c || c `elem` ("_'" :: String)) (reverse text))
      own = [ T.unpack n | Just n <- map (fmap nameText . nameOf) (psciLetBindings st)
                         , not (null word), T.pack word `T.isPrefixOf` n ]
      start = if null cs then length text - length word else length unused
  pure ok { rCompletions = Just (start, nub (own <> map replacement cs)) }

-- | One REPL input: possibly several commands (imports, a declaration group, an expression).
runInput :: FilePath -> Bool -> String -> IO Response
runInput file withDeps text = case parseInput file text of
  Left e -> pure (failed e)
  Right cmds -> do
    r <- go ok cmds
    pure $ if withDeps then r { rDeps = Just (analyze cmds) } else r
  where
  go acc [] = pure acc
  go acc (c : cs) = do
    r <- command c
    let acc' = acc { rOutput = rOutput acc <> rOutput r, rJs = maybe (rJs acc) Just (rJs r)
                   , rMain = maybe (rMain acc) Just (rMain r)
                   , rEffectful = rEffectful acc || rEffectful r }
    if rOk r then go acc' cs else pure acc' { rOk = False, rErrors = rErrors r }

-- | Run a temporary module against the state; on success keep the new state.
withModule :: PSCiState -> P.Module -> ((P.ExternsFile, P.Environment) -> IO Response) -> IO Response
withModule st m k = do
  r <- runMake (rebuild (loadedExterns st) M.empty m)
  case r of
    Left errs -> pure (failed (errorsText errs))
    Right x -> k x

command :: Command -> IO Response
command cmd = do
  st <- readIORef stateRef
  case cmd of
    Expression val -> withModule st (createTemporaryModule True st val) $ \(_, env) -> do
      js <- emitted (P.ModuleName "$PSCI")
      let effectful = maybe False (\(ty, _, _) -> isEffectful ty)
            (M.lookup (P.mkQualified (P.Ident "it") (P.ModuleName "$PSCI")) (P.names env))
      pure ok { rJs = Just (M.singleton "$PSCI" js), rMain = Just "$main", rEffectful = effectful }
    Decls ds -> do
      -- unlike purs repl, a declaration replaces older ones of the same name (notebook cells
      -- are re-run), e.g. both the signature and the equations of a redefined value
      let new = S.fromList (mapMaybe nameOf ds)
          replaced = filter (maybe True (`S.notMember` new) . nameOf)
          st' = updateLets (\old -> replaced old ++ ds) st
      withModule st' (createTemporaryModule False st' (P.Literal P.nullSourceSpan (P.ObjectLiteral []))) $
        \_ -> writeIORef stateRef st' >> pure ok
    Import im -> do
      let st' = updateImportedModules (im :) st
      withModule st' (createTemporaryModuleForImports st') $ \_ -> writeIORef stateRef st' >> pure ok
    TypeOf val -> withModule st (createTemporaryModule False st val) $ \(_, env) ->
      pure $ case M.lookup (P.mkQualified (P.Ident "it") (P.ModuleName "$PSCI")) (P.names env) of
        Just (ty, _, _) -> ok { rOutput = [P.prettyPrintType maxBound ty <> "\n"] }
        Nothing -> failed "Could not find type"
    KindOf typ -> withModule st (createTemporaryModuleForKind st typ) $ \(_, env) ->
      let mName = P.ModuleName "$PSCI" in
      case M.lookup (P.Qualified (P.ByModuleName mName) (P.ProperName "IT")) (P.typeSynonyms env) of
        Just (_, typ') -> do
          let chk = (P.emptyCheckState env) { P.checkCurrentModule = Just mName }
              check :: StateT P.CheckState (ExceptT P.MultipleErrors (Writer P.MultipleErrors)) a -> Either P.MultipleErrors (a, P.CheckState)
              check sew = fst . runWriter . runExceptT $ runStateT sew chk
          pure $ case check (snd <$> P.kindOf typ') of
            Left errs -> failed (errorsText errs)
            Right (kind, _) -> ok { rOutput = [P.prettyPrintType 1024 kind <> "\n"] }
        Nothing -> pure (failed "Could not find kind")
    BrowseModule mn -> do
      let modules = S.fromList (C.primModules <> (P.getModuleName . fst <$> psciLoadedExterns st))
          qual = fromMaybe mn (lookup (Just mn) [ (q, m) | (m, _, q) <- psciImportedModules st ])
      pure $ if qual `S.member` modules
        then ok { rOutput = [printModuleSignatures qual (psciEnvironment st)] }
        else failed ("Module '" <> T.unpack (P.runModuleName mn) <> "' is not valid.")
    ShowInfo QueryLoaded -> pure ok { rOutput = [unlines (sort [ T.unpack (P.runModuleName (P.getModuleName m)) | (m, _) <- psciLoadedExterns st ])] }
    ShowInfo QueryImport -> pure ok { rOutput = [unlines (sort [ "import " <> T.unpack (P.runModuleName m) | (m, _, _) <- psciImportedModules st ])] }
    ShowInfo QueryPrint -> let (m, i) = psciInteractivePrint st in
      pure ok { rOutput = [T.unpack (P.runModuleName m <> "." <> P.runIdent i) <> "\n"] }
    SetInteractivePrint new -> do
      let st' = setInteractivePrint new st
          zero = P.Literal P.nullSourceSpan (P.NumericLiteral (Left 0))
      withModule st' (createTemporaryModule True st' zero) $ \_ -> writeIORef stateRef st' >> pure ok
    ClearState -> do
      writeIORef stateRef (updateLets (const []) (updateImportedModules (const []) st))
      pure ok
    ReloadState -> pure ok
    ShowHelp -> pure ok { rOutput = [helpMessage] }
    CompleteStr _ -> pure ok
    PasteLines -> pure ok
    QuitPSCi -> pure ok
