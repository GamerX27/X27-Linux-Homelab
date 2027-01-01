# App store

The apps in the dashboard's App store. This folder isn't part of the OS image build: every
machine downloads it from this repo (the `main` branch on `:stable`, `testing` on `:testing`)
20 seconds after the dashboard starts and every 6 hours after that. A push here reaches
machines without a new image or a reboot. **Check for updates** on the App store page fetches it
right away.

Installed apps whose compose file wasn't edited are updated to a changed template by
themselves (with a backup and Undo); edited ones get a side-by-side compare. So a change here
lands on running apps: test it first (below), and push to `testing` before `main`.

## Layout

```
store.json            {"format": 4}: the newest format the dashboard reads (see below)
ICONS.md              where the icons come from
apps/<id>/            one folder per app; <id> is lower-case letters, digits and -
  app.json            name, category, description, website, the install dialog's options, notes
  compose.yml         the compose template
  icon.svg            the store card's icon
  env                 optional: the stack's .env template
  files/...           optional: starter files written into the stack folder before the first start
```

Templates are Go `text/template` with `[[ ]]` delimiters, so compose's own `${VAR}` and
`$$` are left alone. They get `[[.Name]]` (the stack name, use it for `container_name`),
`[[.UID]]`/`[[.GID]]`, `[[.TZ]]`, `[[.Opt.<id>]]` for each option, `[[.Bind.<id>]]` for a port
option's host-side binding, `[[.Secret.<id>]]` for secrets and `[[.GPU]]` (nil without one;
`[[template "gpu" .]]` hands it to a service). Look at an existing app close to yours, and see
`dashboard/internal/catalog/catalog.go` for every field.

Option kinds: `port`, `folder`, `text` and `secret` (generated when left empty, unless
`"required": true`). A port option takes a port (`8222`) or `address:port` (`127.0.0.1:8222`)
to bind only that address. In `ports:`, use `[[.Bind.<id>]]` for the host side and
`[[.Opt.<id>]]` for the container port (and for env vars and notes). `"required": true` on a
text or secret means the install dialog won't go on without it. Secrets are only kept in the
app's `.env`.

Everything but secrets can be changed after installing, under Settings on the app's page: the
dashboard renders the app again with the new answers (backing up the old files), changes only
the `.env` lines whose rendered value changed, and restarts the app if it runs. So put settings
an app reads at start in its compose file or `env`, not in starter files (those are written
once). A text option whose default is `localhost` is an address list: the install dialog fills
in `localhost <the machine's address>`.

No one-shot setup containers: they show as stopped next to the app and look like a fault. Do
setup work in the main container before it starts (a wrapping `entrypoint`, or the image's own
start hooks, as Nextcloud does).

## Test a change

```bash
cd dashboard
go test ./internal/catalog/ ./internal/storefetch/ ./internal/storesync/
```

Every app has to load, render with its defaults (and with each GPU it supports) and give a
valid compose file (`docker compose config`, when Docker is installed). The `store` workflow
runs the same on GitHub. A machine runs the same load and render check on each download, and
keeps the store it has when the check fails.

## Format

`store.json`'s `format` is the newest store format a dashboard has to understand. A dashboard
turns down a store with a higher format and keeps its current one, so: when an app needs
something a released dashboard doesn't read yet (a new `app.json` field, a new option kind,
a new template field), add it to the dashboard, raise `catalog.Format` there and `format`
here, and push the store change only after the OS images with that dashboard are out.
Dashboards also reject unknown `app.json` fields, which is what makes this safe.

Format 4 added `pgData` to `app.json`: the `.env` key that holds the app's Postgres folder. Set it
when a store update upgrades the database in place with an image that keeps the old one in
`<major>.bak` (Immich's `-upgrade` images), so **Undo** puts the old database back too.
