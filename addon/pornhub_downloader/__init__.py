import os
import sys

from flask import Blueprint


def _templates_dir() -> str:
    """
    В EXE шаблоны лежат в _MEIPASS/addon/pornhub_downloader/templates.
    В dev — рядом с этим файлом, в addon/pornhub_downloader/templates.
    """
    if hasattr(sys, '_MEIPASS'):
        return os.path.join(
            sys._MEIPASS, 'addon', 'pornhub_downloader', 'templates'
        )
    return os.path.join(os.path.abspath(os.path.dirname(__file__)), 'templates')


pornhub_bp = Blueprint(
    'pornhub',
    __name__,
    url_prefix='/pornhub',
    template_folder=_templates_dir(),
)

from . import routes  # noqa: E402,F401