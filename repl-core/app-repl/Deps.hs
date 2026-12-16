{-# LANGUAGE LambdaCase #-}
{-# LANGUAGE OverloadedStrings #-}

-- | Dependency analysis of REPL inputs, for reactive notebooks: which top-level names an input
-- defines and which it uses, and whether an expression is an Effect. Only computed when a request
-- asks for it ({"deps": true}).
--
-- Uses are syntactic and conservative: every unqualified value, constructor, operator, type and
-- class name an input mentions, including ones bound locally (the kernel intersects them with
-- the names notebook cells define, so a local name that shadows a definition only adds an edge).
module Deps
  ( Analysis(..)
  , analyze
  , nameOf
  , nameText
  , isEffectful
  ) where

import Prelude

import Data.Aeson ((.=))
import Data.Aeson qualified as A
import Data.Maybe (mapMaybe)
import Data.Set (Set)
import Data.Set qualified as S
import Data.Text (Text)
import Language.PureScript qualified as P
import Language.PureScript.Interactive.Types (Command(..))

data Analysis = Analysis
  { aDefines :: Set Text
  , aUses :: Set Text
  -- | imports (module names) and instances change what other inputs mean without a name to
  -- depend on
  , aImports :: Set Text
  , aInstances :: Bool
  }

instance Semigroup Analysis where
  Analysis d u i n <> Analysis d' u' i' n' = Analysis (d <> d') (u <> u') (i <> i') (n || n')

instance Monoid Analysis where
  mempty = Analysis mempty mempty mempty False

instance A.ToJSON Analysis where
  toJSON a = A.object
    [ "defines" .= S.toList (aDefines a)
    , "uses" .= S.toList (aUses a S.\\ aDefines a)
    , "imports" .= S.toList (aImports a)
    , "instances" .= aInstances a
    ]

analyze :: [Command] -> Analysis
analyze = foldMap command
  where
  command (Import (mn, _, _)) = mempty { aImports = S.singleton (P.runModuleName mn) }
  command (Decls ds) = foldMap declaration ds
  command (Expression e) = mempty { aUses = exprUses e }
  command _ = mempty

declaration :: P.Declaration -> Analysis
declaration d = Analysis
  { aDefines = S.fromList (mapMaybe (fmap nameText . nameOf) [d]) <> constructors d
  , aUses = declUses d
  , aImports = mempty
  , aInstances = case d of
      P.TypeInstanceDeclaration{} -> True
      _ -> False
  }
  where
  constructors (P.DataDeclaration _ _ _ _ ctors) =
    S.fromList [ P.runProperName (P.dataCtorName c) | c <- ctors ]
  constructors _ = mempty

-- | The name a declaration defines, including type and kind signatures (which 'P.declName'
-- leaves out), so that redefining a value also drops its old signature.
nameOf :: P.Declaration -> Maybe P.Name
nameOf (P.TypeDeclaration td) = Just (P.IdentName (P.tydeclIdent td))
nameOf (P.KindDeclaration _ P.ClassSig n _) = Just (P.TyClassName (P.coerceProperName n))
nameOf (P.KindDeclaration _ _ n _) = Just (P.TyName n)
nameOf d = P.declName d

nameText :: P.Name -> Text
nameText = \case
  P.IdentName i -> P.runIdent i
  P.ValOpName o -> P.runOpName o
  P.TyName n -> P.runProperName n
  P.TyOpName o -> P.runOpName o
  P.DctorName n -> P.runProperName n
  P.TyClassName n -> P.runProperName n
  P.ModName m -> P.runModuleName m

-- | Unqualified references (qualified ones point into imported modules, not to cells).
local :: (a -> Text) -> P.Qualified a -> Set Text
local f (P.Qualified (P.BySourcePos _) x) = S.singleton (f x)
local _ _ = mempty

exprUses :: P.Expr -> Set Text
declUses :: P.Declaration -> Set Text
(declUses, exprUses) = (fd, fe)
  where
  (fd, fe, _, _, _) = P.everythingOnValues (<>) decl expr binder (const mempty) (const mempty)
  decl = \case
    P.TypeDeclaration td -> typeUses (P.tydeclType td)
    P.DataDeclaration _ _ _ _ ctors -> foldMap (foldMap (typeUses . snd) . P.dataCtorFields) ctors
    P.TypeSynonymDeclaration _ _ _ ty -> typeUses ty
    P.TypeInstanceDeclaration _ _ _ _ _ deps cls tys _ ->
      local P.runProperName cls <> foldMap typeUses tys <> foldMap constraintUses deps
    _ -> mempty
  expr = \case
    P.Var _ q -> local P.runIdent q
    P.Constructor _ q -> local P.runProperName q
    P.Op _ q -> local P.runOpName q
    P.TypedValue _ _ ty -> typeUses ty
    _ -> mempty
  binder = \case
    P.ConstructorBinder _ q _ -> local P.runProperName q
    P.OpBinder _ q -> local P.runOpName q
    _ -> mempty

typeUses :: P.SourceType -> Set Text
typeUses = P.everythingOnTypes (<>) $ \case
  P.TypeConstructor _ q -> local P.runProperName q
  P.ConstrainedType _ c _ -> constraintUses c
  _ -> mempty

constraintUses :: P.SourceConstraint -> Set Text
constraintUses c = local P.runProperName (P.constraintClass c)

-- | Whether a value of this type is an action: Effect a or Aff a (after foralls/constraints).
isEffectful :: P.SourceType -> Bool
isEffectful = go
  where
  go = \case
    P.ForAll _ _ _ _ ty _ -> go ty
    P.ConstrainedType _ _ ty -> go ty
    P.TypeApp _ f _ -> isAction f
    _ -> False
  isAction = \case
    P.TypeConstructor _ (P.Qualified (P.ByModuleName m) n) ->
      (P.runModuleName m, P.runProperName n) `elem` [("Effect", "Effect"), ("Effect.Aff", "Aff")]
    _ -> False
