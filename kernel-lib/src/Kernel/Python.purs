-- | Python in the notebook: CPython with packages from emscripten-forge (pyjs), one interpreter
-- | per kernel session, shared with `%%python` cells. Values cross over as copies: arrays and
-- | records become lists and dicts, functions become callables; lists, dicts and numpy arrays
-- | come back as JavaScript values, read with `FromPython`.
module Kernel.Python
  ( Python
  , python
  , install
  , exec
  , eval
  , evalAs
  , get
  , getAs
  , set
  , class FromPython
  , fromPython
  , class FromPythonFields
  , fromPythonFields
  , decode
  ) where

import Prelude

import Control.Monad.Except (runExcept)
import Data.Either (Either(..))
import Data.List.NonEmpty (head)
import Data.Maybe (Maybe(..))
import Data.Symbol (class IsSymbol, reflectSymbol)
import Data.Traversable (traverse)
import Effect (Effect)
import Effect.Aff (Aff)
import Effect.Aff.Compat (EffectFnAff, fromEffectFnAff)
import Effect.Exception (throw)
import Foreign (F, Foreign, isNull, isUndefined, readArray, readBoolean, readInt, readNumber, readString, renderForeignError)
import Foreign.Index (readProp)
import Prim.Row as Row
import Prim.RowList (class RowToList, Cons, Nil, RowList)
import Record.Unsafe (unsafeSet)
import Type.Proxy (Proxy(..))

foreign import data Python :: Type

foreign import _python :: EffectFnAff Python
foreign import _install :: Python -> Array String -> EffectFnAff Unit

-- | The session's Python (started on first use; `%%python` cells use the same one).
python :: Aff Python
python = fromEffectFnAff _python

-- | Install packages from emscripten-forge (like `%install-python`).
install :: Python -> Array String -> Aff Unit
install py packages = fromEffectFnAff (_install py packages)

-- | Run statements.
foreign import exec :: Python -> String -> Effect Unit

-- | The value of the last line as a JavaScript value (a copy: list -> Array, dict -> object,
-- | numpy array -> typed array).
eval :: Python -> String -> Effect Foreign
eval = evalImpl

foreign import evalImpl :: Python -> String -> Effect Foreign

-- | A global variable of Python's `__main__` (also those of `%%python` cells).
foreign import get :: Python -> String -> Effect Foreign

-- | Make a value a Python global: numbers, strings, booleans as they are, arrays -> list,
-- | records -> dict, functions -> callables (use `mkFn2`, `mkEffectFn1`, ... for several arguments
-- | or effects).
foreign import set :: forall a. Python -> String -> a -> Effect Unit

-- | `eval`, read as a PureScript type (throws if the value does not fit).
evalAs :: forall a. FromPython a => Python -> String -> Effect a
evalAs py code = eval py code >>= decode

-- | `get`, read as a PureScript type.
getAs :: forall a. FromPython a => Python -> String -> Effect a
getAs py name = get py name >>= decode

-- | Read a value that came from Python, or throw with what did not fit.
decode :: forall a. FromPython a => Foreign -> Effect a
decode v = case runExcept (fromPython v) of
  Right a -> pure a
  Left errs -> throw ("Kernel.Python: " <> renderForeignError (head errs))

-- | PureScript types that values from Python can be read as.
class FromPython a where
  fromPython :: Foreign -> F a

instance FromPython Foreign where
  fromPython = pure

instance FromPython Number where
  fromPython = readNumber

instance FromPython Int where
  fromPython = readInt

instance FromPython String where
  fromPython = readString

instance FromPython Boolean where
  fromPython = readBoolean

instance FromPython Unit where
  fromPython _ = pure unit

-- | a list, tuple or numpy array (typed arrays are copied to an Array)
instance FromPython a => FromPython (Array a) where
  fromPython v = readArray (typedToArray v) >>= traverse fromPython

-- | None is Nothing
instance FromPython a => FromPython (Maybe a) where
  fromPython v
    | isNull v || isUndefined v = pure Nothing
    | otherwise = Just <$> fromPython v

-- | a dict with (at least) these keys
instance (RowToList r rl, FromPythonFields rl r) => FromPython (Record r) where
  fromPython = fromPythonFields (Proxy :: Proxy rl)

class FromPythonFields (rl :: RowList Type) (r :: Row Type) | rl -> r where
  fromPythonFields :: Proxy rl -> Foreign -> F (Record r)

instance FromPythonFields Nil () where
  fromPythonFields _ _ = pure (emptyRecord unit)

instance
  ( IsSymbol k
  , FromPython a
  , FromPythonFields tail r'
  , Row.Cons k a r' r
  , Row.Lacks k r'
  ) =>
  FromPythonFields (Cons k a tail) r where
  fromPythonFields _ v = do
    let key = reflectSymbol (Proxy :: Proxy k)
    x <- (readProp key v >>= fromPython) :: F a
    rest <- fromPythonFields (Proxy :: Proxy tail) v
    pure (unsafeSet key x rest)

foreign import typedToArray :: Foreign -> Foreign
foreign import emptyRecord :: forall r. Unit -> Record r
