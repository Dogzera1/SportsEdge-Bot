"""WSGI config for espn_service project."""

import os

from django.core.wsgi import get_wsgi_application

# Vercel exposes these system variables at function runtime when system
# environment variables are enabled. Select production-safe host settings by
# default there, while preserving the existing local development default.
_is_vercel = any(os.environ.get(name) for name in ("VERCEL", "VERCEL_ENV", "VERCEL_URL"))
_default_settings = "config.settings.vercel" if _is_vercel else "config.settings.local"
os.environ.setdefault("DJANGO_SETTINGS_MODULE", _default_settings)

application = get_wsgi_application()
