"""Write the .ico used for the .exe: python tools/make_icon.py build/icon.ico"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from bridge.icon import save_ico  # noqa: E402

out = sys.argv[1] if len(sys.argv) > 1 else "icon.ico"
os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
save_ico(out)
print("wrote", out)
