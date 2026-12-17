-- | The output of the running cell. All cells of a session run in one hidden page (so values
-- | computed by earlier cells are reused); code that shows something (the DOM, p5, Halogen) puts
-- | it into this element, which is in the notebook.
module Kernel.Output (element, onCleanup) where

import Prelude

import Effect (Effect)
import Web.HTML.HTMLElement (HTMLElement)

-- | The running cell's output element. Call it when the cell starts, before the first
-- | asynchronous step (e.g. first thing in `launchAff_` or `runHalogenAff`); it throws if no cell
-- | is running.
foreign import element :: Effect HTMLElement

-- | Run an action when the running cell's output goes away: the cell runs again, its output is
-- | cleared, the notebook is closed. Use it to stop what the cell started (a p5 sketch's
-- | `remove()`, a Halogen app's `dispose`, a timer). Same rule as `element`: call it when the
-- | cell starts.
foreign import onCleanup :: Effect Unit -> Effect Unit
