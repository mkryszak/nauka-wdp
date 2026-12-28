from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from flask import Flask

from .bank import QuestionBank
from .db import close_db, init_db
from .routes import bp


def create_app(test_config: Optional[dict] = None) -> Flask:
    base_dir = Path(__file__).resolve().parent.parent
    instance_dir = base_dir / "instance"
    instance_dir.mkdir(parents=True, exist_ok=True)

    app = Flask(
        __name__,
        instance_path=str(instance_dir),
        template_folder="templates",
        static_folder="static",
    )

    default_db = os.environ.get("DATABASE_PATH") or str(instance_dir / "wdp.db")
    app.config.from_mapping(
        SECRET_KEY=os.environ.get("SECRET_KEY", "dev-wdp-uw-2010-change-in-prod"),
        DATABASE=default_db,
        DATA_DIR=str(base_dir / "data"),
        COOKIE_SECURE=os.environ.get("COOKIE_SECURE", "").lower() in ("1", "true", "yes"),
    )

    if test_config is not None:
        app.config.update(test_config)

    app.extensions["question_bank"] = QuestionBank(Path(app.config["DATA_DIR"]))

    app.teardown_appcontext(close_db)
    with app.app_context():
        init_db()

    app.register_blueprint(bp)
    return app
