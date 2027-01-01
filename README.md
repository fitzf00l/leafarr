# Leafarr

Request ebooks and audiobooks. Hardcover (or Open Library if no Hardcover token is set) is the catalog. When Chaptarr is connected, an approved request is added and searched there. Without Chaptarr, Leafarr looks for a matching release on your indexers, sends it to your download client, and files the finished book into the matching library folder. Admins can approve requests first.

## What it does

- Discover and search Hardcover: covers, authors, series, ratings, editions, ISBN, plus Want to Read and Currently Reading shelves
- Discover can hide books already in the library and still fill each row with more titles
- Discover filters for date range, publisher, and genre, and can hide books already marked Read on the connected Hardcover account
- Discover rows for the books most mentioned on r/Fantasy and r/printSF when an existing Reddit app is configured, plus public Goodreads fantasy and science fiction lists that need no Reddit credentials. Both are matched to the catalog so they can be requested
- Book listings can switch between cover cards and a compact list
- Comics, graphic novels, and manga are left out of search, Discover, lists, authors, and series, including comic-only authors
- Open Library remains available when Hardcover is not configured
- Connect to Chaptarr so approved ebook and audiobook requests are monitored and searched there
- Request an ebook, an audiobook, or both for the same title
- Request every book in a series or by an author, and watch an author for new books
- Authors tab for author search, series pages, and watches
- Library setup wizard to scan existing folders and record authors and series you already own, with catalog matching in the background for every author found
- Background Hardcover requests are paced below its rate limit, leave room for browsing and search, and wait and continue when rate limited
- Discover rows, catalog matches, and the library index are cached in `DATA_DIR/cache` and refreshed in the background
- Pick language, format, publisher, and ISBN before requesting
- Request with pending / downloading / available status
- Admin approval, or auto-approve per user
- Scores ebook releases on title, author, ISBN, format (EPUB preferred), language, and seeders
- Scores audiobook releases on title, author, format (M4B preferred), unabridged, language, and seeders
- Prowlarr and Newznab indexers (ebook categories `7020,7000`, audiobook categories `3030,3000`)
- SABnzbd, NZBGet, qBittorrent, Transmission
- Imports ebooks to the ebook library and audiobooks to the audiobook library as `Author/Title`, and writes `metadata.json` plus a cover
- Local accounts
- Discord and ntfy notifications
- One Node.js process, JSON files, no database

## Requirements

- Node.js 20+ or Docker
- A download client and Prowlarr or a Newznab indexer, once you want automatic grabs

## Run

```bash
cd leafarr
DATA_DIR=./data LIBRARY_DIR=./library AUDIOBOOK_DIR=./audiobooks node server.mjs
```

Open `http://localhost:5058` and create the owner account.

### Docker

```bash
docker compose up -d --build
```

Put downloads and the libraries on the same disk so torrents can be hardlinked.

## First start

1. Create the owner account.
2. Open **Library setup** to scan the ebook and audiobook folders, then add or monitor authors and series you already own.
3. In **Settings**, add a Hardcover API token and connect Chaptarr. Prowlarr, indexers, and download clients are only needed when Chaptarr is off. Reddit no longer lets accounts create new apps. If a script or web app is still listed, the Reddit settings page explains how to reuse its client id and secret for the r/Fantasy and r/printSF Discover rows. Without those credentials, Discover uses public Goodreads fantasy and science fiction lists.
4. Other people sign in with a local account.

Ebook indexer categories are `7020` and `7000`. Audiobook categories are `3030` and `3000`. Add the broader Books category if a search finds nothing.

## Legal

Leafarr is a search and automation tool. It does not host, index, or provide any content. You are responsible for complying with the laws of your country and the terms of the services you connect. Hardcover, Open Library, Reddit, and Goodreads are separate projects. Leafarr is not affiliated with them.

## License

MIT
