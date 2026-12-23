from __future__ import annotations

import os
import uvicorn

from .app import create_app

app = create_app()


def main() -> None:
    port = int(os.environ.get("PORT", "3000"))
    host = os.environ.get("HOST", "127.0.0.1")
    uvicorn.run("kindlefeed.server:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
