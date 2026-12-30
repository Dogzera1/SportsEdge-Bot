# Sofascore Python Service

This provides the reference Python proxy service utilizing Django REST Framework to access Sofascore APIs securely by bypassing standard WAF defenses using `curl_cffi`.

## Installation

Ensure you have Python 3.12+ installed.

```bash
python -m venv venv
venv\Scripts\activate
pip install -e ".[dev]"
```

## Running the API

```bash
python manage.py runserver
```

## Available Proxy Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/sofascore/event/{id}/` | GET | Fetch Sofascore event details using Chromium TLS bypass |
| `/api/v1/sofascore/team/{id}/` | GET | Fetch Sofascore team profile |
| `/api/v1/sofascore/schedule/{sport}/{date}/` | GET | Fetch Sofascore scheduled events by sport and date |
| `/api/v1/sofascore/proxy/{upstream_path}` | GET | Pass through any relative Sofascore API v1 GET endpoint, including query parameters |

The generic proxy keeps the upstream host fixed at `api.sofascore.com` and only accepts a relative path. Examples:

```text
/api/v1/sofascore/proxy/sport/basketball/scheduled-events/2026-12-30
/api/v1/sofascore/proxy/event/123456/lineups
/api/v1/sofascore/proxy/event/123456/statistics
/api/v1/sofascore/proxy/event/123456/odds/1/all?market=1
```

Configure the bot's `SOFASCORE_PROXY_BASE` as the full `/api/v1/sofascore` prefix. Existing sport-specific routes remain supported.

## Client

The core request logic bypassing the API defense is contained natively within `clients/sofascore_client.py`.
