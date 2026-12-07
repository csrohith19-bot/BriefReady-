# BriefReady backend

## Run locally with Node

Install Node.js 22.5 or newer. From the project folder, run:

    npm start

Open http://127.0.0.1:3000. The default SQLite database is backend/data/briefready.sqlite.

## Run with Docker

Install Docker with Compose support, then run from the project folder:

    docker compose up --build

Open http://127.0.0.1:3000. Compose stores the database in a named volume, so recreating the container does not erase project data.

## Deploy to a public URL

Deploy this repository as a Docker web service, not as a static site. Configure the host to:

- route HTTPS traffic to the container port 3000 (the server also accepts the platform PORT variable);
- mount a persistent disk at /var/lib/briefready and set DATA_DIR to that same path;
- set NODE_ENV=production and COOKIE_SECURE=1 after HTTPS is enabled;
- use GET /api/health as the health check;
- run one application instance while using SQLite.

The persistent disk is essential: the container filesystem can be replaced during redeploys. Keep the disk attached to the same service and back it up. Do not place the SQLite database in the image.

This setup is intended for a small, single-instance deployment. If you need multiple application instances, move to a hosted PostgreSQL database before scaling; SQLite files cannot safely act as a shared database across replicas.

## Data and security

SQLite is initialized from schema.sql on startup. The schema stores accounts and sessions, profiles and follows, project posts and media, comments, private offers, deals and checkpoint history, reviews, message requests and conversations, and grouped notifications. Passwords are scrypt-hashed and sessions use HTTP-only cookies.

The existing local database is excluded from Git and the Docker build context. Existing browser localStorage demo data is not imported automatically. Preserve the local database before replacing or deleting the project folder.
