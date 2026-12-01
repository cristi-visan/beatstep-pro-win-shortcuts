"""Run from source without a console window: double-click, or `pythonw BeatStepBridge.pyw`."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bridge.app import main  # noqa: E402

sys.exit(main())
