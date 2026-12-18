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
-- Unlike purs repl, declarations are not kept as let bindings that every later evaluation
-- recomputes: each declaration group becomes a module PSCI.CellN (importing the session's imports,
-- including earlier cells), which the kernel evaluates once; later inputs import it. A newer
-- definition of a name hides the older one in those imports (like a JS kernel's redefinitions:
-- code compiled against the old definition keeps it).
--
-- Protocol: the host writes a JSON request to repl/request.json in the WASI file system, calls
-- the exported repl_step, and reads repl/response.json.
--
--   {"cmd":"load", "files":[...]}       parse + make the given modules (after installs; build time)
--                                       response "modules": loaded modules in dependency order
--   {"cmd":"loadExterns", "modules":[...]}
--                                       load precompiled modules from their externs only, in the
--                                       given (dependency) order, after those loaded already
--                                       (modules loaded already are skipped): no make; the kernel
--                                       loads core modules when they are first imported
--   {"cmd":"input", "text":"...", "file":"cells/cell-3.purs"|null, "deps":bool}
--                                       a REPL input (imports, declarations, an expression,
--                                       `x <- action` (an Effect or Aff whose result is kept as x),
--                                       :type/:kind/:browse/:show/:clear/:print ...); "file"
--                                       names it in source positions (errors, source maps);
--                                       "deps": also return its dependency analysis (Deps.hs)
--   {"cmd":"analyze", "text":"...", "file":...}
--                                       only parse and analyse an input (no compile, no state)
--   {"cmd":"forget", "names":[...]}     drop the declarations defining these names
--   {"cmd":"complete", "text":"..."}    completions for the end of text (purs repl's completer):
--                                       {"completions":{"start":n, "matches":[...]}}
--   {"cmd":"model", "modules":[...]}    the structure of these modules and of the notebook's own
--                                       definitions (as module "Notebook"): imports, types,
--                                       classes, instances, values with types, and the types each
--                                       refers to: {"model":{"modules":[...]}} (for %model)
--   {"cmd":"module", "file":"...", "foreign":"..."|null}
--                                       compile a whole module (a notebook "module cell")
--
-- Response: {"ok":bool, "output":"...", "errors":"..."|null, "js":{module:{file:text}}|null,
--            "main":"$main"|null, "deps":{defines, uses, imports, instances, effectful, handles}|null,
--            "steps":[what the kernel does with the input's modules, in order:
--                     {"cell":"PSCI.Cell3"} evaluate a cell module, or
--                     {"bind":{"action":"PSCI.Cell4","aff":bool,"cell":"PSCI.Cell5","name":"x"}}
--                     run the action module's `it` (Effect, or Aff until it completes), give
--                     its result to the cell module's `foreign import x` (through
--                     globalThis.__purescriptKernel.bound), evaluate that cell module]}
module Main (main) where

import Prelude

import Control.Exception (SomeException, displayException, try)
import Control.Monad (foldM, forM)
import Control.Monad.IO.Class (liftIO)
import Data.Aeson ((.:), (.:?), (.=))
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as A
import Data.ByteString.Lazy qualified as BL
import Data.IORef (IORef, atomicModifyIORef', newIORef, readIORef, writeIORef)
import Data.Bifunctor (bimap)
import Data.Char (isAlphaNum, isDigit)
import Data.List (isPrefixOf, nub, partition)
import Data.List (foldl', sort)
import Data.List.NonEmpty qualified as NE
import Data.Map qualified as M
import Data.Maybe (fromMaybe)
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Control.Monad.Trans.State.Strict (StateT, runStateT)
import Control.Monad.Trans.Except (ExceptT, runExceptT)
import Control.Monad.Writer.Strict (Writer, runWriter, runWriterT)
import Language.PureScript qualified as P
import Language.PureScript.CST qualified as CST
import Language.PureScript.CST.Monad qualified as CSTM
import Language.PureScript.Constants.Prim qualified as C
import Language.PureScript.Interactive.Completion (completion')
import Language.PureScript.Interactive.Message (helpMessage)
import Language.PureScript.Interactive.Module (createTemporaryModule, createTemporaryModuleForImports, createTemporaryModuleForKind, importDecl, modulesDir)
import Language.PureScript.Interactive.Parser (parseCommand)
import Language.PureScript.Interactive.Printer (printModuleSignatures)
import Language.PureScript.Interactive.Types

import Deps (Analysis, analyze, isEffectful)
import System.Directory (doesFileExist)
import System.FilePath ((</>))
import System.IO (hFlush, stdout)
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

-- | Number of the last cell module (PSCI.CellN); never reused, the kernel keeps old ones loaded.
{-# NOINLINE cellCounter #-}
cellCounter :: IORef Int
cellCounter = unsafePerformIO (newIORef 0)

data Response = Response
  { rOk :: Bool
  , rOutput :: [String]
  , rErrors :: Maybe String
  , rJs :: Maybe (M.Map Text (M.Map Text Text))
  , rMain :: Maybe Text
  , rDeps :: Maybe Analysis
  -- | an expression's value is an Effect/Aff (known after compiling)
  , rEffectful :: Bool
  -- | names the input defined whose values are handles to mutable things (dependency analysis)
  , rHandles :: [Text]
  -- | completions: start of the word in the text, and the candidates
  , rCompletions :: Maybe (Int, [String])
  -- | modules loaded by "load", in dependency order
  , rModules :: Maybe [Text]
  -- | what the kernel does with the input's modules, in order
  , rSteps :: [Step]
  -- | the structure of modules (model)
  , rModel :: Maybe A.Value
  }

data Step
  = StepCell P.ModuleName
  | StepBind { bindAction :: P.ModuleName, bindAff :: Bool, bindCell :: P.ModuleName, bindName :: Text }

instance A.ToJSON Step where
  toJSON (StepCell mn) = A.object ["cell" .= P.runModuleName mn]
  toJSON (StepBind act aff cell name) = A.object
    ["bind" .= A.object ["action" .= P.runModuleName act, "aff" .= aff, "cell" .= P.runModuleName cell, "name" .= name]]

ok :: Response
ok = Response True [] Nothing Nothing Nothing Nothing False [] Nothing Nothing [] Nothing

failed :: String -> Response
failed e = Response False [] (Just e) Nothing Nothing Nothing False [] Nothing Nothing [] Nothing

instance A.ToJSON Response where
  toJSON r = A.object
    [ "ok" .= rOk r, "output" .= concat (rOutput r), "errors" .= rErrors r
    , "js" .= rJs r, "main" .= rMain r
    , "deps" .= fmap (\a -> case A.toJSON a of
        A.Object o -> A.Object (o <> ("effectful" A..= rEffectful r) <> ("handles" A..= rHandles r))
        v -> v) (rDeps r)
    , "completions" .= fmap (\(start, ms) -> A.object ["start" .= start, "matches" .= ms]) (rCompletions r)
    , "modules" .= rModules r, "steps" .= rSteps r, "model" .= rModel r ]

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
    "model" -> model <$> (fromMaybe [] <$> o .:? "modules")
    "module" -> compileModule <$> o .: "file" <*> o .:? "foreign"
    _ -> fail ("unknown cmd " <> T.unpack cmd)

errorsText :: P.MultipleErrors -> String
errorsText = P.prettyPrintMultipleErrors P.defaultPPEOptions

runMake :: P.Make a -> IO (Either P.MultipleErrors a)
runMake mk = fst <$> P.runMake options mk
  where
  -- source maps for the browser's devtools and for mapping runtime errors back to cells
  -- CoreFn (corefn.json) for the call graph of %model calls
  options = P.defaultOptions { P.optionsCodegenTargets = S.fromList [P.JS, P.JSSourceMap, P.CoreFn] }

-- | Make actions writing to modulesDir; foreign modules from the given map.
actions :: M.Map P.ModuleName (Either P.RebuildPolicy FilePath) -> M.Map P.ModuleName FilePath -> P.MakeActions P.Make
actions filePathMap foreigns =
  (P.buildMakeActions modulesDir filePathMap foreigns False) { P.progress = report }
  where
  -- one line per compiled module on stdout ("@progress 37 210 Halogen.Query"); the worker
  -- forwards it to the kernel while make is still running (progress of %install)
  report (P.CompilingModule mn index) = liftIO $ do
    putStrLn ("@progress " <> maybe "0 0" (\(i, n) -> show i <> " " <> show n) index <> " " <> T.unpack (P.runModuleName mn))
    hFlush stdout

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
      resetNamesEnv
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
          writeIORef stateRef (withLoaded (const (loaded ++ kept)) st)
          pure ok { rOutput = ["loaded " <> show (length externs) <> " modules\n"]
                  , rModules = Just (map (P.runModuleName . P.efModuleName) externs) }

-- | Load precompiled modules from their externs alone (no parsing, no make), in the given
-- dependency order, after the modules loaded already (their dependencies must be loaded or in
-- the list). The REPL needs a module's AST only for its name (completion, :browse), so it gets a
-- stub. Fails if an externs file is missing or from another compiler version.
loadExterns :: [Text] -> IO Response
loadExterns requested = do
  st0 <- readIORef stateRef
  let known = S.fromList [ P.runModuleName (P.getModuleName m) | (m, _) <- psciLoadedExterns st0 ]
      names = filter (`S.notMember` known) requested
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
        -- appended: the cached name environment is extended, not rebuilt
        writeIORef stateRef (withLoaded (++ loaded) st)
        pure ok { rOutput = ["loaded " <> show (length loaded) <> " modules\n"] }

loadedExterns :: PSCiState -> [P.ExternsFile]
loadedExterns = map snd . psciLoadedExterns

-- | Rebuild one module against the loaded externs (purs repl's 'rebuild'). The type environment
-- is lazy: only :kind needs it (types of values come from the module's externs, 'valueType').
rebuild :: [P.ExternsFile] -> M.Map P.ModuleName FilePath -> P.Module -> P.Make (P.ExternsFile, P.Environment)
rebuild externs foreigns m = do
  env <- namesEnv externs
  ext <- P.rebuildModule' (actions (M.singleton (P.getModuleName m) (Left P.RebuildAlways)) foreigns) env externs m
  pure (ext, foldl' (flip P.applyExternsFileToEnvironment) P.initEnvironment (externs ++ [ext]))

-- | The name environment of the loaded externs. rebuildModule computes it from all of them for
-- every input; it is kept here and extended when modules are appended (cells). Loads and module
-- cells, which replace modules, start it again ('resetNamesEnv').
{-# NOINLINE namesEnvRef #-}
namesEnvRef :: IORef ([P.ModuleName], P.Env)
namesEnvRef = unsafePerformIO (newIORef ([], P.primEnv))

resetNamesEnv :: IO ()
resetNamesEnv = writeIORef namesEnvRef ([], P.primEnv)

namesEnv :: [P.ExternsFile] -> P.Make P.Env
namesEnv externs = do
  (known, env) <- liftIO (readIORef namesEnvRef)
  let names = map P.efModuleName externs
      (base, new) = if known `isPrefixOf` names then (env, drop (length known) externs) else (P.primEnv, externs)
  env' <- fmap fst . runWriterT $ foldM P.externsEnv base new
  liftIO (writeIORef namesEnvRef (names, env'))
  pure env'

-- | The type of a value a compiled module defines (e.g. `it`), from its externs.
valueType :: P.ExternsFile -> Text -> Maybe P.SourceType
valueType ext name = case [ ty | P.EDValue i ty <- P.efDeclarations ext, P.runIdent i == name ] of
  ty : _ -> Just ty
  [] -> Nothing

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
          -- modules that import it (directly or not), e.g. cell modules using an earlier version:
          -- they are not part of its compile (they would need it), and come after it again
          dependents = importersOf mn (map snd others)
          (independent, dependent) = partition (\(m', _) -> P.getModuleName m' `S.notMember` dependents) others
          foreigns = maybe M.empty (M.singleton mn) foreignFile
      resetNamesEnv
      r <- runMake (rebuild (map snd independent) foreigns m)
      case r of
        Left errs -> pure (failed (errorsText errs))
        Right (ext, _) -> do
          -- those built against the old version keep it (like a redefinition) as long as they
          -- still fit the new one; one that does not (it imported a name that is gone) is dropped,
          -- with its import in the session
          kept <- fitting (map snd independent ++ [ext]) dependent
          let dropped = S.fromList [ P.getModuleName m' | (m', _) <- dependent ] S.\\ S.fromList [ P.getModuleName m' | (m', _) <- kept ]
              -- imports of the module in the session that name what it no longer exports
              exported = S.fromList (concatMap refKeys (P.efExports ext))
              fits ref = all (`S.member` exported) (refKeys ref)
              adjust im@(i, ty, q)
                | i /= mn = (im, [])
                | otherwise = case ty of
                    P.Explicit refs -> ((i, P.Explicit (filter fits refs), q), filter (not . fits) refs)
                    P.Hiding refs -> ((i, P.Hiding (filter fits refs), q), [])
                    P.Implicit -> (im, [])
              adjusted = map adjust (psciImportedModules st)
              gone = nub [ keyText k | (_, refs) <- adjusted, r <- refs, k <- refKeys r ]
          resetNamesEnv
          writeIORef stateRef
            . withImports (const [ im | (im@(i, _, _), _) <- adjusted, i `S.notMember` dropped ])
            . withLoaded (const (independent ++ [(m, ext)] ++ kept))
            $ st
          js <- emitted mn
          pure ok { rJs = Just (M.singleton (P.runModuleName mn) js)
                  , rOutput = [ "no longer imported from " <> T.unpack (P.runModuleName mn) <> " (not exported any more): "
                                <> T.unpack (T.intercalate ", " gone) <> "\n" | not (null gone) ] }

-- | The modules among these that import mn, directly or through others.
importersOf :: P.ModuleName -> [P.ExternsFile] -> S.Set P.ModuleName
importersOf mn exts = go (S.singleton mn)
  where
  go found =
    let more = S.fromList [ P.efModuleName e | e <- exts, P.efModuleName e `S.notMember` found
                          , any ((`S.member` found) . P.eiModule) (P.efImports e) ]
    in if S.null more then S.delete mn found else go (found <> more)

-- | The modules (in order) whose interfaces still fit on top of base; the others are left out.
fitting :: [P.ExternsFile] -> [(P.Module, P.ExternsFile)] -> IO [(P.Module, P.ExternsFile)]
fitting base candidates = do
  start <- runMake (fmap fst . runWriterT $ foldM P.externsEnv P.primEnv base)
  either (const (pure [])) (`go` candidates) start
  where
  go _ [] = pure []
  go env ((m, e) : rest) = do
    r <- runMake (fmap fst . runWriterT $ P.externsEnv env e)
    case r of
      Right env' -> ((m, e) :) <$> go env' rest
      Left _ -> go env rest

-- | A part of an input: one of purs repl's commands, or `x <- action`.
data Input = Cmd Command | Bind P.Ident P.Expr

-- | For the dependency analysis a bind is a definition of its name.
asCommand :: Input -> Command
asCommand (Cmd c) = c
asCommand (Bind i e) = Decls [P.ValueDecl (P.nullSourceSpan, []) i P.Public [] [P.MkUnguarded e]]

-- | Parse an input like purs repl's parseCommand, but with a file name for the source spans
-- (purs repl uses "" for all inputs, so source maps could not tell cells apart), and binds.
parseInput :: FilePath -> String -> Either String [Input]
parseInput _ text@(':' : _) = map Cmd <$> parseCommand text
parseInput file text =
  bimap (CST.prettyPrintError . NE.head) (mergeDecls . snd)
    . CST.runTokenParser (parseMany command <* CSTM.token CST.TokEof)
    . CST.lexTopLevel
    $ T.pack text
  where
  parseMany = CSTM.manyDelimited CST.TokLayoutStart CST.TokLayoutEnd CST.TokLayoutSep
  command = CSTM.oneOf $ NE.fromList
    [ bind
    , Cmd . (\(_, mn, declType, asQ) -> Import (mn, declType, asQ)) . CST.convertImportDecl file <$> CST.parseImportDeclP
    , Cmd . Decls . CST.convertDeclaration file <$> CST.parseDeclP
    , Cmd . Expression . CST.convertExpr file <$> CST.parseExprP
    ]
  -- name <- expression
  bind = do
    name <- CSTM.munch
    case CST.tokValue name of
      CST.TokLowerName [] n -> do
        arrow <- CSTM.munch
        case CST.tokValue arrow of
          CST.TokLeftArrow _ -> Bind (P.Ident n) . CST.convertExpr file <$> CST.parseExprP
          _ -> CSTM.parseFail arrow CST.ErrToken
      _ -> CSTM.parseFail name CST.ErrToken
  -- consecutive declarations form one group (e.g. a signature and its equations)
  mergeDecls (Cmd (Decls as) : bs) = case mergeDecls bs of
    Cmd (Decls bs') : cs' -> Cmd (Decls (as <> bs')) : cs'
    cs' -> Cmd (Decls as) : cs'
  mergeDecls (a : bs) = a : mergeDecls bs
  mergeDecls [] = []

-- | Dependency analysis only: parse, no compile, no state change.
analyzeInput :: FilePath -> String -> IO Response
analyzeInput file text = pure $ case parseInput file text of
  Left e -> failed e
  Right cmds -> ok { rDeps = Just (analyze (map asCommand cmds)) }

-- | Drop the declarations that define these names (cells deleted from a reactive notebook).
forget :: [Text] -> IO Response
forget names = do
  st <- readIORef stateRef
  writeIORef stateRef (hideNames True ((`elem` names) . keyText) st)
  pure ok

-- * Session state
--
-- purs repl's updateImportedModules and updateLoadedExterns recompute the import/export
-- environment of all loaded modules on every change (~0.4 s each with the core set). Only
-- completion uses it, so these set the fields and leave it to be computed when it is asked for.

withImports :: ([ImportedModule] -> [ImportedModule]) -> PSCiState -> PSCiState
withImports f (PSCiState i l x p is es) = lazyImportExports (PSCiState (f i) l x p is es)

withLoaded :: ([(P.Module, P.ExternsFile)] -> [(P.Module, P.ExternsFile)]) -> PSCiState -> PSCiState
withLoaded f (PSCiState i l x p is es) = lazyImportExports (PSCiState i l (f x) p is es)

lazyImportExports :: PSCiState -> PSCiState
lazyImportExports st@(PSCiState i l x p _ _) =
  let full = updateImportExports st in PSCiState i l x p (psciImports full) (psciExports full)

-- * Cell modules

isCellModule :: P.ModuleName -> Bool
isCellModule (P.ModuleName n) = "PSCI.Cell" `T.isPrefixOf` n

-- | A name a module exports, in its namespace (types and classes share one, so do values and
-- data constructors).
data Key = KValue Text | KType Text | KValueOp Text | KTypeOp Text
  deriving (Eq, Ord)

keyText :: Key -> Text
keyText (KValue t) = t
keyText (KType t) = t
keyText (KValueOp t) = t
keyText (KTypeOp t) = t

refKeys :: P.DeclarationRef -> [Key]
refKeys ref = case ref of
  P.ValueRef _ i -> [KValue (P.runIdent i)]
  P.TypeRef _ t cs -> KType (P.runProperName t) : map (KValue . P.runProperName) (fromMaybe [] cs)
  P.TypeClassRef _ c -> [KType (P.runProperName c)]
  P.ValueOpRef _ o -> [KValueOp (P.runOpName o)]
  P.TypeOpRef _ o -> [KTypeOp (P.runOpName o)]
  _ -> []

-- | The ref that hides an export (a type with all its constructors).
hidingRef :: P.DeclarationRef -> Maybe P.DeclarationRef
hidingRef ref = case ref of
  P.TypeRef ss t _ -> Just (P.TypeRef ss t Nothing)
  P.TypeInstanceRef {} -> Nothing
  P.ModuleRef {} -> Nothing
  P.ReExportRef {} -> Nothing
  _ -> Just ref

-- | What a loaded module exports (re-exports unwrapped).
exportsOf :: PSCiState -> P.ModuleName -> [P.DeclarationRef]
exportsOf st mn = map unwrap (maybe [] P.efExports (lookup mn [ (P.efModuleName e, e) | e <- loadedExterns st ]))
  where
  unwrap (P.ReExportRef _ _ ref) = unwrap ref
  unwrap ref = ref

-- | Hide matching names in the session's unqualified imports, so that a cell's definition wins
-- over older ones (`map = 3` makes `import Prelude` `import Prelude hiding (map)`). With
-- cellsOnly, only in the imports of cell modules.
hideNames :: Bool -> (Key -> Bool) -> PSCiState -> PSCiState
hideNames cellsOnly gone st = withImports (map hide) st
  where
  matching mn = [ r | r <- exportsOf st mn, any gone (refKeys r) ]
  hide im@(mn, ty, Nothing) | not cellsOnly || isCellModule mn = case (ty, matching mn) of
    (_, []) -> im
    (P.Implicit, rs) -> (mn, P.Hiding (hiding rs []), Nothing)
    (P.Hiding old, rs) -> (mn, P.Hiding (old ++ hiding rs old), Nothing)
    (P.Explicit refs, _) -> (mn, P.Explicit (filter (not . any gone . refKeys) refs), Nothing)
  hide im = im
  hiding rs old = nub [ r' | r <- rs, Just r' <- [hidingRef r], r' `notElem` old ]

-- | Names the notebook's cells define that are still visible.
cellNames :: PSCiState -> [Text]
cellNames st = nub
  [ keyText k | (mn, P.Hiding hidden, _) <- psciImportedModules st, isCellModule mn
              , let gone = S.fromList (concatMap refKeys hidden)
              , r <- exportsOf st mn, k <- refKeys r, k `S.notMember` gone ]

-- | A declaration group as a new cell module, imported from now on.
--
-- An instance must live in the module of its class or of a type in its head: an instance for a
-- type an earlier cell defines (an orphan here) is compiled together with that cell's
-- declarations, as a new cell module that replaces it.
defineCell :: PSCiState -> [P.Declaration] -> IO Response
defineCell st ds = do
  first <- newCellName >>= \mn -> compileCell st mn [] M.empty ds
  case first of
    Left errs | cells@(_ : _) <- orphanHomes errs -> do
      merged <- newCellName >>= \mn -> compileCell st mn [] M.empty (concatMap cellDecls cells ++ ds)
      either (pure . failed . errorsText) (cellDefined st) merged
    Left errs -> pure (failed (errorsText errs))
    Right x -> cellDefined st x
  where
  orphanHomes errs = nub
    [ mn | e <- P.runMultipleErrors errs
         , P.OrphanInstance _ _ homes _ <- [P.unwrapErrorMessage e]
         , mn <- S.toList homes, isCellModule mn, mn `elem` [ m | (m, _, _) <- psciImportedModules st ] ]
  cellDecls mn = concat
    [ filter (not . isImport) decls | (P.Module _ _ mn' decls _, _) <- psciLoadedExterns st, mn' == mn ]
  isImport P.ImportDeclaration {} = True
  isImport _ = False

newCellName :: IO P.ModuleName
newCellName = do
  n <- atomicModifyIORef' cellCounter (\i -> (i + 1, i + 1))
  pure (P.ModuleName ("PSCI.Cell" <> T.pack (show n)))

-- | Compile declarations as cell module mn (with the session's imports, extra imports and a
-- foreign module).
compileCell :: PSCiState -> P.ModuleName -> [ImportedModule] -> M.Map P.ModuleName FilePath -> [P.Declaration]
            -> IO (Either P.MultipleErrors (P.Module, P.ExternsFile))
compileCell st mn extra foreigns ds = do
  let m = P.Module P.nullSourceSpan [] mn (map importDecl (psciImportedModules st ++ extra) ++ ds) Nothing
  fmap ((m,) . fst) <$> runMake (rebuild (loadedExterns st) foreigns m)

-- | `x <- action`: the action becomes a module whose `it` the kernel runs (an Effect, or an Aff
-- until it completes); x is a `foreign import x :: Result` of a new cell module, whose foreign
-- module takes the result from the kernel. So x is computed once, like a definition.
defineBind :: PSCiState -> P.Ident -> P.Expr -> IO Response
defineBind st ident expr
  | T.any (== '\'') (P.runIdent ident) = pure (failed ("bind a name without ' (" <> T.unpack (P.runIdent ident) <> " <- ...)"))
  | otherwise = do
  first <- action expr
  -- an action in any monad (`xs <- pure [1]`) runs as an Effect, as purs repl evaluates it
  second <- case first of
    Right (_, _, Nothing) -> action (P.TypedValue True expr (P.srcTypeApp effect P.srcTypeWildcard))
    _ -> pure first
  case (first, second) of
    (Left e, _) -> pure (failed e)
    (_, Right ((act, actExt), _, Just (aff, result))) -> do
          let actMn = P.getModuleName act
          mn <- newCellName
          let name = P.runIdent ident
              foreignFile = "repl/foreign-" <> T.unpack (P.runModuleName mn) <> ".js"
              -- the result type is fully qualified: import the modules it mentions by their names
              quals = [ (m, P.Implicit, Just m) | m <- typeModules result ]
              decl = P.ExternDeclaration (P.nullSourceSpan, []) ident result
          writeFile foreignFile $ T.unpack $ "export const " <> name <> " = globalThis.__purescriptKernel.bound("
            <> T.pack (show (P.runModuleName mn)) <> ", " <> T.pack (show name) <> ");\n"
          cell <- compileCell st mn quals (M.singleton mn foreignFile) [decl]
          case cell of
            Left errs -> pure (failed (errorsText errs))
            Right x -> do
              res <- cellDefined (withLoaded (++ [(act, actExt)]) st) x
              actJs <- emitted actMn
              pure res { rJs = Just (M.insert (P.runModuleName actMn) actJs (fromMaybe M.empty (rJs res)))
                       , rSteps = [StepBind actMn aff mn name], rEffectful = True }
    -- not an action, also not as an Effect: report the type it has
    (Right (_, ty, _), _) ->
      pure (failed (T.unpack (P.runIdent ident) <> " <- ... needs an Effect or Aff action; this has type\n  "
                    <> P.prettyPrintType maxBound ty))

  where
  effect = P.srcTypeConstructor (P.Qualified (P.ByModuleName (P.ModuleName "$Effect")) (P.ProperName "Effect"))
  -- compile `it = e` as a module of its own; its type, and the action's result type
  action e = do
    actMn <- newCellName
    let P.Module ss cs _ ds ex = createTemporaryModule False st e
        act = P.Module ss cs actMn ds ex
    r <- runMake (rebuild (loadedExterns st) M.empty act)
    pure $ case r of
      Left errs -> Left (errorsText errs)
      Right (actExt, _) -> case valueType actExt "it" of
        Nothing -> Left "Could not find the action's type"
        Just ty -> Right ((act, actExt), ty, actionResult ty)

-- | Values of these cell modules that are handles: their type is an opaque foreign type (a
-- `foreign import data`, e.g. Ref, STRef, Python, HTMLElement) other than Effect and Aff.
-- Effectful cells that use the same handle depend on each other's effects.
handlesOf :: PSCiState -> [P.ModuleName] -> [Text]
handlesOf st mns =
  [ P.runIdent i | e <- loadedExterns st, P.efModuleName e `elem` mns, P.EDValue i ty <- P.efDeclarations e, isHandle ty ]
  where
  isHandle ty = case headConstructor ty of
    Just (P.Qualified (P.ByModuleName m) t)
      | not (isPrim m)
      , (P.runModuleName m, P.runProperName t) `notElem` [("Effect", "Effect"), ("Effect.Aff", "Aff")] ->
          or [ True | e <- loadedExterns st, P.efModuleName e == m
                    , P.EDType n _ (P.ExternData _) <- P.efDeclarations e, n == t ]
    _ -> False
  isPrim m = P.runModuleName m == "Prim" || "Prim." `T.isPrefixOf` P.runModuleName m
  headConstructor ty = case ty of
    P.ForAll _ _ _ _ inner _ -> headConstructor inner
    P.ConstrainedType _ _ inner -> headConstructor inner
    P.TypeApp _ f _ -> headConstructor f
    P.KindApp _ f _ -> headConstructor f
    P.TypeConstructor _ q -> Just q
    _ -> Nothing

stepModules :: [Step] -> [P.ModuleName]
stepModules = map module'
  where
  module' (StepCell mn) = mn
  module' (StepBind _ _ mn _) = mn

-- | The result type of an Effect or Aff (with the action's type variables), and whether it is
-- an Aff.
actionResult :: P.SourceType -> Maybe (Bool, P.SourceType)
actionResult = go id
  where
  go wrap ty = case ty of
    P.ForAll a vis v k inner _ -> go (wrap . (\t -> P.ForAll a vis v k t Nothing)) inner
    P.TypeApp _ (P.TypeConstructor _ (P.Qualified (P.ByModuleName m) n)) res
      | (P.runModuleName m, P.runProperName n) == ("Effect", "Effect") -> Just (False, wrap res)
      | (P.runModuleName m, P.runProperName n) == ("Effect.Aff", "Aff") -> Just (True, wrap res)
    _ -> Nothing

typeModules :: P.SourceType -> [P.ModuleName]
typeModules = nub . P.everythingOnTypes (++) modules
  where
  modules (P.TypeConstructor _ (P.Qualified (P.ByModuleName m) _)) = [m]
  modules (P.TypeOp _ (P.Qualified (P.ByModuleName m) _)) = [m]
  modules _ = []

cellDefined :: PSCiState -> (P.Module, P.ExternsFile) -> IO Response
cellDefined st (m, ext) = do
      let mn = P.getModuleName m
          new = S.fromList (concatMap refKeys (P.efExports ext))
          st' = withLoaded (++ [(m, ext)])
              . withImports ((mn, P.Hiding [], Nothing) :)
              $ hideNames False (`S.member` new) st
      writeIORef stateRef st'
      js <- emitted mn
      pure ok { rJs = Just (M.singleton (P.runModuleName mn) js), rSteps = [StepCell mn] }

-- * Model: the structure of modules as data (%model)

-- | Modules (by name) and the notebook's own definitions (the visible names of the cell modules,
-- as module "Notebook"), from their externs.
model :: [Text] -> IO Response
model names = do
  st <- readIORef stateRef
  let byName = M.fromList [ (P.runModuleName (P.efModuleName e), e) | e <- loadedExterns st ]
      asts = M.fromList [ (P.runModuleName (P.getModuleName m), m) | (m, _) <- psciLoadedExterns st ]
      -- type signatures as written (the externs have type synonyms expanded)
      signatures mn = M.fromList
        [ (P.runIdent i, ty) | Just (P.Module _ _ _ decls _) <- [M.lookup mn asts]
                             , P.TypeDeclaration (P.TypeDeclarationData _ i ty) <- decls ]
      everything = const True
      requested =
        [ moduleModel n (signatures n) [ P.runModuleName (P.eiModule i) | i <- P.efImports e ] [ (d, everything) | d <- P.efDeclarations e ]
        | n <- names, Just e <- [M.lookup n byName] ]
      cells = [ (mn, hidden) | (mn, P.Hiding hidden, _) <- psciImportedModules st, isCellModule mn ]
      notebookDecls =
        [ (d, (`S.notMember` S.fromList (concatMap refKeys hidden)))
        | (mn, hidden) <- reverse cells, Just e <- [M.lookup (P.runModuleName mn) byName], d <- P.efDeclarations e ]
      sessionImports = nub [ P.runModuleName m | (m, _, _) <- psciImportedModules st, not (isCellModule m) ]
      notebookSignatures = M.unions [ signatures (P.runModuleName mn) | (mn, _) <- cells ]
      notebook = [ moduleModel "Notebook" notebookSignatures sessionImports notebookDecls | not (null notebookDecls) ]
  pure ok { rModel = Just (A.object ["modules" .= (requested ++ notebook)]) }

moduleModel :: Text -> M.Map Text P.SourceType -> [Text] -> [(P.ExternsDeclaration, Key -> Bool)] -> A.Value
moduleModel name sigs imports ds = A.object
  [ "name" .= name
  , "imports" .= filter (\m -> m /= "Prim" && not ("Prim." `T.isPrefixOf` m)) imports
  , "types" .= nubOn fst
      ( [ (P.runProperName n, dataJson n declType args ctors)
        | (P.EDType n _ (P.DataType declType args ctors), visible) <- ds, visible (KType (P.runProperName n))
        , userType n ]
     ++ [ (P.runProperName n, A.object ["name" .= P.runProperName n, "kind" .= ("foreign" :: Text)])
        | (P.EDType n _ (P.ExternData _), visible) <- ds, visible (KType (P.runProperName n)), userType n ]
     ++ [ (P.runProperName n, A.object
            [ "name" .= P.runProperName n, "kind" .= ("synonym" :: Text), "params" .= map fst args
            , "type" .= typeText ty, "refs" .= refs ty ])
        | (P.EDTypeSynonym n args ty, visible) <- ds, visible (KType (P.runProperName n)), userType n ] )
  , "classes" .=
      [ A.object
          [ "name" .= P.runProperName n, "params" .= map fst args
          , "superclasses" .= [ cleanRef (P.showQualified P.runProperName (P.constraintClass c)) | c <- cs ]
          , "members" .= [ A.object ["name" .= P.runIdent i, "type" .= typeText ty, "refs" .= refs ty] | (i, ty) <- members ] ]
      | (P.EDClass n args members cs _ _, visible) <- ds, visible (KType (P.runProperName n)) ]
  , "instances" .=
      [ A.object
          [ "name" .= P.runIdent iname, "class" .= cleanRef (P.showQualified P.runProperName cls)
          , "types" .= map typeText tys, "refs" .= nub (concatMap refs tys) ]
      | (P.EDInstance cls iname _ _ tys _ _ _ _ _, _) <- ds ]
  , "values" .= nubOn fst
      [ (P.runIdent i, A.object ["name" .= P.runIdent i, "type" .= typeText sig, "refs" .= refs sig])
      | (P.EDValue i ty, visible) <- ds, visible (KValue (P.runIdent i)), P.runIdent i `notElem` memberNames
      , let sig = fromMaybe ty (M.lookup (P.runIdent i) sigs) ]
  ]
  where
  -- not the compiler's own types for classes (the class as a type, its dictionary Class$Dict)
  userType n = P.runProperName n `notElem` classNames && not (T.any (== '$') (P.runProperName n))
  classNames = [ P.runProperName n | (P.EDClass n _ _ _ _ _, _) <- ds ]
  memberNames = [ P.runIdent i | (P.EDClass _ _ members _ _ _, _) <- ds, (i, _) <- members ]
  dataJson n declType args ctors = A.object
    [ "name" .= P.runProperName n
    , "kind" .= (if declType == P.Newtype then "newtype" else "data" :: Text)
    , "params" .= [ a | (a, _, _) <- args ]
    , "constructors" .= [ A.object ["name" .= P.runProperName c, "fields" .= map typeText fs, "refs" .= nub (concatMap refs fs)]
                        | (c, fs) <- ctors ] ]
  -- the latest definition of a name first (cells are listed newest first)
  nubOn f = map snd . nubBy' f
  nubBy' f = foldr (\x acc -> if any ((== f x) . f) acc then acc else x : acc) [] . reverse

-- | A type as text, without the notebook's internal cell module names.
typeText :: P.SourceType -> Text
typeText = T.replace " ," "," . T.unwords . T.words . replaceCells "" . T.pack . P.prettyPrintType maxBound

-- | The types a type refers to (qualified; the notebook's as Notebook.X), without Prim's.
refs :: P.SourceType -> [Text]
refs = nub . filter (not . ("Prim." `T.isPrefixOf`)) . map cleanRef . P.everythingOnTypes (++) ctor
  where
  ctor (P.TypeConstructor _ q) = [P.showQualified P.runProperName q]
  ctor _ = []

cleanRef :: Text -> Text
cleanRef = replaceCells "Notebook."

-- | Replace "PSCI.CellN." (the notebook's cell modules) in a text.
replaceCells :: Text -> Text -> Text
replaceCells new t = case T.breakOn "PSCI.Cell" t of
  (before, rest)
    | T.null rest -> before
    | otherwise ->
        let afterDigits = T.dropWhile isDigit (T.drop 9 rest)
        in case T.stripPrefix "." afterDigits of
             Just tail' | T.length afterDigits < T.length (T.drop 9 rest) -> before <> new <> replaceCells new tail'
             _ -> before <> "PSCI.Cell" <> replaceCells new (T.drop 9 rest)

-- | Completions for the end of a line, with purs repl's completer (names in scope, modules,
-- types, directives).
complete :: String -> IO Response
complete text = do
  st <- readIORef stateRef
  (unused, cs) <- runReaderT (completion' (reverse text, "")) st
  -- purs repl's completer only knows loaded modules; add the notebook's own definitions
  let word = reverse (takeWhile (\c -> isAlphaNum c || c `elem` ("_'" :: String)) (reverse text))
      own = [ T.unpack n | n <- cellNames st, not (null word), T.pack word `T.isPrefixOf` n ]
      start = if null cs then length text - length word else length unused
  pure ok { rCompletions = Just (start, nub (own <> map replacement cs)) }

-- | One REPL input: possibly several commands (imports, a declaration group, an expression).
runInput :: FilePath -> Bool -> String -> IO Response
runInput file withDeps text = case parseInput file text of
  Left e -> pure (failed e)
  Right cmds -> do
    r <- go ok cmds
    if withDeps
      then do
        st <- readIORef stateRef
        pure r { rDeps = Just (analyze (map asCommand cmds)), rHandles = handlesOf st (stepModules (rSteps r)) }
      else pure r
  where
  go acc [] = pure acc
  go acc (c : cs) = do
    r <- case c of
      Cmd cmd -> command cmd
      Bind name e -> readIORef stateRef >>= \st -> defineBind st name e
    let acc' = acc { rOutput = rOutput acc <> rOutput r, rJs = rJs r <> rJs acc
                   , rMain = maybe (rMain acc) Just (rMain r), rSteps = rSteps acc <> rSteps r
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
    Expression val -> withModule st (createTemporaryModule True st val) $ \(ext, _) -> do
      js <- emitted (P.ModuleName "$PSCI")
      let effectful = maybe False isEffectful (valueType ext "it")
      pure ok { rJs = Just (M.singleton "$PSCI" js), rMain = Just "$main", rEffectful = effectful }
    Decls ds -> defineCell st ds
    Import im -> do
      let st' = withImports (im :) st
      withModule st' (createTemporaryModuleForImports st') $ \_ -> writeIORef stateRef st' >> pure ok
    TypeOf val -> withModule st (createTemporaryModule False st val) $ \(ext, _) ->
      pure $ case valueType ext "it" of
        Just ty -> ok { rOutput = [P.prettyPrintType maxBound ty <> "\n"] }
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
    ShowInfo QueryImport -> pure ok { rOutput = [unlines (sort [ "import " <> T.unpack (P.runModuleName m) | (m, _, _) <- psciImportedModules st, not (isCellModule m) ])] }
    ShowInfo QueryPrint -> let (m, i) = psciInteractivePrint st in
      pure ok { rOutput = [T.unpack (P.runModuleName m <> "." <> P.runIdent i) <> "\n"] }
    SetInteractivePrint new -> do
      let st' = setInteractivePrint new st
          zero = P.Literal P.nullSourceSpan (P.NumericLiteral (Left 0))
      withModule st' (createTemporaryModule True st' zero) $ \_ -> writeIORef stateRef st' >> pure ok
    ClearState -> do
      writeIORef stateRef (withImports (const []) st)
      pure ok
    ReloadState -> pure ok
    ShowHelp -> pure ok { rOutput = [helpMessage] }
    CompleteStr _ -> pure ok
    PasteLines -> pure ok
    QuitPSCi -> pure ok
