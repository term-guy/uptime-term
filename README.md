<div align="center" width="100%">
    <img src="./public/icon.svg" width="128" alt="Uptime Kuma Logo" />
</div>

# Uptime Term

Uptime Term is a fork of [Uptime Kuma](https://github.com/louislam/uptime-kuma), the self-hosted monitoring tool by [Louis Lam](https://github.com/louislam). It adds a **mesh**: several servers that monitor each other, check each other's pages, and each show the results of all of them.

> [!NOTE]
> This is an independent fork, not an official Uptime Kuma release. It is based on Uptime Kuma 3.0.0-beta.4, and the app still shows the Uptime Kuma name and version. Please report problems with this fork [here](https://github.com/term-guy/uptime-term/issues), not to the Uptime Kuma project.

## 🕸️ Mesh

A single monitoring server cannot tell you that it is down itself, and it cannot tell a dead server from a broken network link. A mesh can:

```mermaid
graph LR
    A[server1] <--> B[server2]
    B <--> C[server3]
    A <--> C
```

- **Servers watch each other.** Every server checks all the others, every 30 seconds by default.
- **One consolidated view.** The **Servers** page on any server shows who sees whom as up or down, and the monitors of all servers.
- **Shared page checks.** If server1 monitors 4 pages, server2 monitors 2 and server3 monitors 1, each of them checks all 7. On by default.
- **One alert, not three.** A server is reported down only when more than half of the servers that answer agree, and one of them sends the alert. If that one stays silent, another takes over.
- **No central server.** Each server has its own database and keeps working on its own. When a server is down, the others still show its last known results.

### Set up a mesh

Use three or more servers. With only two there is no third opinion, so a broken link between them causes an alert from both sides.

1. Install Uptime Term on each server, each with its own empty `data` folder. Do not copy one from another mesh server: the copy would have the same identity.
2. On every server, open **Settings > Servers**, give it a name and enter the same mesh key. **Generate** creates a key on the first server.
3. On every server, add each of the other servers by its URL.
4. Choose a notification for each added server. This happens by itself if you have a default notification.

The servers must be able to reach each other's URLs, and their clocks must not differ by more than 5 minutes.

### Shared page checks

HTTP(s), keyword and JSON query monitors are shared. On the other servers they appear as monitors named like `Shop website (server2)`, with their own history.

- The server that owns a page controls it: changes, pauses and deletions there carry over. On the other servers you can pause a copy and choose its notifications, tags and group.
- Copies do not notify unless you choose a notification for them, so a broken page is reported once, by its owner. If the owner is down, you get an alert about the server but not about its pages.
- A page that only its owner can reach shows as down on the others. Pause the copies there.

These are never shared:

- pages with a login, a client certificate, custom headers, a request body or a proxy
- pages checked with a method other than GET or HEAD
- local addresses such as `localhost`, and names without a dot such as Docker services

To opt a server out, turn off **Settings > Servers > Check each other's pages**. It then stops checking the pages of the others, and they stop checking its pages. The copies are deleted together with their history; the original monitors are not touched.

### Security

- Requests and responses between servers are signed with the mesh key. The key itself is never sent.
- The data is signed but **not encrypted**. Use HTTPS between the servers.
- Servers exchange monitor names, results, status messages and the addresses of shared pages. Anyone with the mesh key can read them.
- When you change the key, the servers report each other as down until all of them have the new one.

## 🔧 How to Install

### 🐳 Docker Compose

Create a `compose.yaml`:

```yaml
services:
  uptime-term:
    image: ghcr.io/term-guy/uptime-term:v0.2.0
    restart: unless-stopped
    volumes:
      - ./data:/app/data
    ports:
      # <Host Port>:<Container Port>
      - "3001:3001"
```

```bash
docker compose up -d
```

Uptime Term is now running on all network interfaces (e.g. http://localhost:3001 or http://your-ip:3001). Images are available for amd64 and arm64.

> [!WARNING]
> File Systems like **NFS** (Network File System) are **NOT** supported. Please map to a local directory or volume.

### 💪🏻 Non-Docker

Requires [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download/) >= 26.2.

```bash
git clone https://github.com/term-guy/uptime-term.git
cd uptime-term
npm ci
npm run build
npm start
```

Do not use `npm run setup` from the Uptime Kuma instructions. It downloads the original frontend, without the mesh pages.

For reverse proxies and other options, see the [Uptime Kuma wiki](https://github.com/louislam/uptime-kuma/wiki). It applies here too, except for the image name and the update steps.

## 🆙 How to Update

1. Back up the `data` folder.
2. Change the version in `compose.yaml`.
3. Run `docker compose up -d`.

The same steps switch an existing Uptime Kuma installation to Uptime Term. The database is upgraded on the first start, so you need the backup to go back.

## ⭐ Features from Uptime Kuma

- Monitoring uptime for HTTP(s) / TCP / HTTP(s) Keyword / HTTP(s) Json Query / Websocket / Ping / DNS Record / Push / Steam Game Server / Docker Containers
- Notifications via Telegram, Discord, Gotify, Slack, Pushover, Email (SMTP), and [90+ notification services](src/components/notifications)
- [Multi Languages](src/lang) (the mesh pages are in English only)
- Multiple status pages, which can be mapped to specific domains
- Ping chart, certificate info, proxy support and 2FA

## 🛠️ Development

```bash
npm ci
npm run dev
```

The mesh code is in [`server/mesh`](server/mesh). Its tests start three real servers:

```bash
TEST_BACKEND=1 node --import=tsx --import=./test/setup.ts --test test/backend-test/test-mesh.ts test/backend-test/test-mesh-rules.ts
```

Pushing a tag such as `v0.2.0` builds the Docker image and publishes it to the GitHub Container Registry.

## ❤️ Credits and License

Almost everything here is the work of [Louis Lam](https://github.com/louislam) and the [Uptime Kuma contributors](https://github.com/louislam/uptime-kuma/graphs/contributors). If you find it useful, please [star](https://github.com/louislam/uptime-kuma) or [sponsor](https://github.com/sponsors/louislam) the original project.

Released under the [MIT License](LICENSE), like Uptime Kuma.
