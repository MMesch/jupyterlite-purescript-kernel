-- | The output of the running cell. All cells of a session run in one hidden page (so values
-- | computed by earlier cells are reused); code that shows something (the DOM, p5, Halogen) puts
-- | it into this element, which is in the notebook.
module Kernel.Output (element) where

import Effect (Effect)
import Web.HTML.HTMLElement (HTMLElement)

-- | The running cell's output element. Call it when the cell starts, before the first
-- | asynchronous step (e.g. first thing in `launchAff_` or `runHalogenAff`); it throws if no cell
-- | is running.
foreign import element :: Effect HTMLElement
