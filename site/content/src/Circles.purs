-- A module in a file: load it with `%load src/Circles.purs` (Circles.js next to it is its
-- foreign module). Edit both files in JupyterLite's editor and run the %load cell again.
module Circles (rings) where

import Prelude

import Effect (Effect)
import Web.HTML.HTMLElement (HTMLElement)
import Web.HTML.HTMLElement (HTMLElement)

-- draw n concentric rings with p5 into an element (see Circles.js)
foreign import rings :: HTMLElement -> Int -> Effect Unit
