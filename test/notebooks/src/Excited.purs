module Excited (excited) where

import Prelude

import Greeting (greet)

excited :: String -> String
excited name = greet name <> "!!!"
