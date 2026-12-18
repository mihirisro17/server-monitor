"""
routes.py — Serves the dashboard HTML
"""
import os
import time
from flask import Blueprint, render_template

main_bp = Blueprint("main", __name__)

def _cache_bust():
    """
    Returns a version string based on the newest mtime among static JS/CSS files.
    Changes automatically whenever you edit/redeploy those files —
    forces browsers to fetch the fresh version instead of using cache.
    """
    static_dir = os.path.join(os.path.dirname(__file__), "static")
    newest = 0
    for root, _, files in os.walk(static_dir):
        for f in files:
            if f.endswith((".js", ".css")):
                path = os.path.join(root, f)
                newest = max(newest, int(os.path.getmtime(path)))
    return newest or int(time.time())

@main_bp.route("/")
def index():
    return render_template("index.html", cache_bust=_cache_bust())