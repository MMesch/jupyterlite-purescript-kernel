// Adapt pristine upstream sources for the wasm32-wasi build of purs-repl-core.
//   node prepare-sources.mjs PURESCRIPT_DIR CHEAPSKATE_DIR
// PURESCRIPT_DIR: purescript at tag v0.15.17; CHEAPSKATE_DIR: cheapskate 0.1.1.2 from Hackage.
// Each edit checks that its anchor exists, so a changed upstream fails loudly instead of
// producing a half-edited tree.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [purescript, cheapskate] = process.argv.slice(2);
if (!purescript || !cheapskate) {
  console.error('usage: node prepare-sources.mjs PURESCRIPT_DIR CHEAPSKATE_DIR');
  process.exit(2);
}

function edit(file, f) {
  const before = readFileSync(file, 'utf8');
  const after = f(before);
  if (after === before) throw new Error(`${file}: edit changed nothing`);
  writeFileSync(file, after);
}
function replaceOnce(text, from, to, what) {
  if (typeof from === 'string' ? !text.includes(from) : !from.test(text)) {
    throw new Error(`anchor not found: ${what}`);
  }
  return text.replace(from, to);
}

// 1. purescript.cabal
edit(join(purescript, 'purescript.cabal'), s => {
  // crypton/memory pull in basement, whose C headers reject wasm32 ("Unknown compiler");
  // Make/Cache.hs (below) hashes with the pure SHA package instead
  s = replaceOnce(s, /^ {4}crypton [^\n]*\n/m, '', 'crypton dependency');
  s = replaceOnce(s, /^ {4}memory [^\n]*\n/m, '', 'memory dependency');
  s = replaceOnce(s, /^( {4}semigroups [^\n]*\n)/m, '$1    SHA >=1.6.4 && <1.7,\n', 'semigroups dependency');
  // monad-logger (used only by the Ide modules, purs's editor server) pulls in conduit-extra ->
  // streaming-commons -> network, which has no sockets on WASI: drop it and the Ide modules
  s = replaceOnce(s, /^ {4}monad-logger [^\n]*\n/m, '', 'monad-logger dependency');
  s = replaceOnce(s, /^ {4}Language\.PureScript\.Ide(\.[\w.]+)?\n/gm, '', 'Ide modules');
  // the purs command line (ide server, publish) needs network, which has no sockets on WASI;
  // only purs-repl-core is built, so drop the purs executable (cabal plans the whole package,
  // `buildable: False` is not enough)
  s = replaceOnce(s, /^executable purs\n[\s\S]*?(?=^(?:executable|test-suite|benchmark) )/m, '', 'purs executable');
  // purescript's own test suite runs the purs executable (build-tool-depends): drop it too
  s = replaceOnce(s, /^test-suite tests\n[\s\S]*$/m, '', 'test suite');
  // cabal would build happy for wasm32 and could not run it: build.sh runs a native happy
  s = replaceOnce(s, /^ {2}build-tool-depends:\n {4}happy:happy [^\n]*\n/m, '', 'happy build tool');
  return s;
});
appendFileSync(join(purescript, 'purescript.cabal'), `
executable purs-repl-core
  import: defaults
  hs-source-dirs: app-repl
  main-is: Main.hs
  other-modules: Deps
  -- a wasm "reactor": the host keeps the instance and calls repl_step repeatedly
  ghc-options: -no-hs-main -optl-mexec-model=reactor "-optl-Wl,--export=hs_init,--export=repl_step"
  build-depends:
    purescript
`);

// 2. Make/Cache.hs: SHA-512 content hashes with Data.Digest.Pure.SHA, stored as lowercase hex
//    (the same cache-db.json format as a native purs)
edit(join(purescript, 'src/Language/PureScript/Make/Cache.hs'), s => {
  s = replaceOnce(s, `import Crypto.Hash (HashAlgorithm, Digest, SHA512)
import Crypto.Hash qualified as Hash
`, '', 'crypto imports');
  s = replaceOnce(s, `import Data.ByteArray.Encoding (Base(Base16), convertToBase, convertFromBase)
`, `import Data.ByteString.Lazy qualified as BL
import Data.Char (isHexDigit)
import Data.Digest.Pure.SHA qualified as SHA
import Data.Text qualified as T
`, 'bytearray import');
  const start = s.indexOf('digestToHex :: Digest a -> Text');
  const end = s.indexOf('type CacheDb = Map ModuleName CacheInfo');
  if (start < 0 || end < 0) throw new Error('anchor not found: ContentHash section');
  return s.slice(0, start) + `-- | SHA-512 of a file's contents, as lowercase hex.
newtype ContentHash = ContentHash
  { unContentHash :: Text }
  deriving (Show, Eq, Ord)

instance Aeson.ToJSON ContentHash where
  toJSON = Aeson.toJSON . unContentHash

instance Aeson.FromJSON ContentHash where
  parseJSON x = do
    str <- Aeson.parseJSON x
    if T.length str == 128 && T.all isHexDigit str
      then pure (ContentHash (T.toLower str))
      else fail "Unable to decode ContentHash"

hash :: BS.ByteString -> ContentHash
hash = ContentHash . T.pack . SHA.showDigest . SHA.sha512 . BL.fromStrict

` + s.slice(end);
});

// 3. cheapskate 0.1.1.2: Control.Monad.RWS no longer re-exports Control.Monad (mtl 2.3)
edit(join(cheapskate, 'Cheapskate/Parse.hs'), s =>
  replaceOnce(s, 'import Control.Monad.RWS\n', 'import Control.Monad.RWS\nimport Control.Monad\n', 'RWS import'));

// 4. Interactive.Types: export PSCiState's constructor and updateImportExports. The update
// functions recompute the import/export environment of all loaded modules on every change
// (~0.4 s with the core set); app-repl/Main.hs sets the fields directly and computes it lazily
// (only completion uses it).
edit(join(purescript, 'src/Language/PureScript/Interactive/Types.hs'), s =>
  replaceOnce(s, /  , PSCiState -- constructor is not exported[^\n]*\n[^\n]*\n/,
    '  , PSCiState(..)\n  , updateImportExports\n', 'PSCiState export'));

console.error('sources prepared');
