-- A module in a file: load it with `%load src/Circles.purs` (Circles.js next to it is its
-- foreign module). Edit both files in JupyterLite's editor and run the %load cell again.
module Circles (rings) where

import Prelude

import Effect (Effect)

-- draw n concentric rings with p5 (see Circles.js)
foreign import rings :: Int -> Effect Unit
