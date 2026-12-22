# Zentra Finance

<img src="public/zentra-mark.svg" width="72" height="72" alt="Zentra logo">

**Local-first, zero-dependency accounting and finance workbench built on Node.js and `node:sqlite`.**
**Node.js ve `node:sqlite` üzerinde çalışan, yerel öncelikli ve sıfır bağımlılıklı muhasebe/finans uygulaması.**

[![CI](https://github.com/aliceinchainsz-hue/zentra-finance/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aliceinchainsz-hue/zentra-finance/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24](https://img.shields.io/badge/node-%3E%3D24.15%20%3C25-339933.svg)](https://nodejs.org)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

License: [MIT](LICENSE) · Source version / Kaynak sürümü: `0.15.2` · Node.js `>=24.15.0 <25`

**0.15.2:** The Windows desktop launcher opens the Zentra-branded first-account form for a new private profile, then opens normal sign-in. **Windows masaüstü başlatıcısı**, yeni özel profil için Zentra logolu ilk hesap formunu, ardından normal girişi açar. See [desktop setup](#graphical-first-setup-desktop-launcher).

The previews below are from [release v0.15.1](https://github.com/aliceinchainsz-hue/zentra-finance/releases/tag/v0.15.1). / Aşağıdaki görseller v0.15.1 yayınına aittir.

[English](#english) · [Türkçe](#türkçe)

![Zentra Finance dashboard with synthetic demo data / sentetik demo verisiyle genel bakış](docs/assets/zentra-finance-dashboard-0151.png)

[Compact-window preview / Dar pencere görünümü](docs/assets/zentra-finance-mobile-0151.png) · [v0.15.1 notes / Sürüm notları](docs/RELEASE-0.15.1.md)

**Try it in one command / Tek komutla deneyin** (Node.js 24.15+, no install step / kurulum adımı yok):

~~~bash
git clone https://github.com/aliceinchainsz-hue/zentra-finance.git zentra-finance && cd zentra-finance && npm run demo   # http://127.0.0.1:4327
~~~


---

## English

### What it is

Zentra Finance is a single-machine finance application for small companies: companies and parties
(customers/suppliers), sales and purchase documents, cash and bank accounts, collections and payments,
stock, orders, returns, reconciliation, period closing, cash-flow and cash-comparison reports. Every
report can be traced back to the source journal entry.

The financial core uses exact scaled `BigInt` money (no floating point), balanced double-entry journals,
append-only posted records with reasoned reversals, idempotent commands, role and company isolation, a
hash-chained audit log, and verified backup/restore into a fresh target.

### Architecture

- **Runtime:** Node.js 24.15+ only. **Zero npm dependencies**: no bundler, no build step, no native add-ons.
  Persistence uses the built-in `node:sqlite` (`DatabaseSync`), HTTP uses `node:http`.
- **`src/core/`**: domain services (`service.mjs` coordinates commands, roles, verification, audit,
  idempotency and reports; `schema.mjs` holds the schema and all registered migrations; current schema 10).
- **`src/server.mjs`**: authoritative local HTTP routes (`/api/login`, `/api/session`,
  `/api/companies/:companyId/...`, `/api/account/...`, `/health`).
- **`public/`**: same-origin static UI (plain ES modules, no framework).
- **`scripts/`**: launcher, first-admin setup, backup/restore, verification and acceptance tools.
- **`test/`**: `node:test` suites; `test/artifacts/` holds frozen historical source fixtures used by
  compatibility and migration tests.

More detail: [docs/API.md](docs/API.md) (HTTP API reference), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/INTEROP_FORMAT.md](docs/INTEROP_FORMAT.md), [docs/github/ARCHITECTURE_AND_API.md](docs/github/ARCHITECTURE_AND_API.md) and
[docs/contracts/CONTRACT.md](docs/contracts/CONTRACT.md).

### Security model (local by design)

- The server listens on **`127.0.0.1` only** (default port `4326`, override with `FINANCE_PORT`)
  and rejects requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`.
- No demo accounts or pre-filled credentials at normal startup. An empty profile stops with
  `FIRST_SETUP_REQUIRED` (exit code 77) until a first administrator is created.
- Normal operation is single-user: a profile with more than one active account is refused (exit code 78).
- Passwords are hashed with `scrypt`; sessions use cookies plus CSRF tokens; commands require an
  `Idempotency-Key`.
- The SQLite file and backups are **not encrypted** by the application. Protect the data folder with OS
  permissions/disk encryption. See [SECURITY.md](SECURITY.md).

### Installation

```bash
git clone https://github.com/aliceinchainsz-hue/zentra-finance.git zentra-finance
cd zentra-finance
node --version   # must be >= 24.15.0 and < 25
```

No `npm install` is required (there are no dependencies). Configuration is via environment variables;
see [.env.example](.env.example) (`FINANCE_PORT`, `FINANCE_DB`). Node does not load `.env` files
automatically.

### Quick start

| Goal | Linux / macOS | Windows (PowerShell) |
|---|---|---|
| Try with synthetic data | `npm run demo` | `npm run demo` |
| Create your real profile | `npm run setup -- --profile ~/zentra-data` | `npm run setup -- --profile $HOME\zentra-data` |
| Start on that profile | `FINANCE_DB=~/zentra-data/finance.sqlite npm start` | `$env:FINANCE_DB="$HOME\zentra-data\finance.sqlite"; npm start` |

`npm run demo` creates a throw-away profile in the OS temp folder, prints the synthetic login and serves it
on `http://127.0.0.1:4327` (override with `FINANCE_PORT`). Never enter real data into the demo profile.
`npm start` on an empty profile stops with `FIRST_SETUP_REQUIRED` (exit 77) and tells you to run `npm run setup`.
Other commands: `npm run check` (static checks), `npm test`, `npm run backup`, `npm run restore`.
Password-protected backups (opt-in): `npm run backup -- --encrypt` ([docs/BACKUP_ENCRYPTION.md](docs/BACKUP_ENCRYPTION.md)). Real-browser checks: `npm ci && npx playwright-core install chromium && npm run test:browser` (dev only).

### Create the first administrator

The first admin is created with a separate, interactive, local CLI (`scripts/first-admin.mjs`). The
password is typed with echo disabled and never passed via argv or environment:

```bash
npm run setup -- --profile <new-profile-directory>   # alias of setup:first-admin
```

The profile directory must not exist yet; its parent must be owned by the current user and private.
See [docs/github/FIRST_ADMIN_CLI.md](docs/github/FIRST_ADMIN_CLI.md).

### Run

```bash
FINANCE_DB=<new-profile-directory>/finance.sqlite npm start
# open http://127.0.0.1:4326
```

Backups (`npm run backup`) are written to a `backups` folder next to the selected data file;
`npm run restore` only publishes into a new, empty target.

### Aging and VAT summary
- Receivables/payables aging per party (not due, 1-30, 31-60, 61-90, 90+ days): GET /api/companies/:id/aging,
  also shown on the payments tracking tab.
- Monthly VAT summary (output VAT 391 vs input VAT 191, reversals and returns included): GET
  /api/companies/:id/vat-summary, Reports -> "KDV özeti". See [docs/API.md](docs/API.md).

### Capacity and barcodes
- ZENTRA_CAPACITY_MIB (16-128, default 16) sets the verified profile capacity; the default is measured
  (npm run bench:verify). The sidebar shows "Kapasite: %N kullanıldı" (GET /api/companies/:id/capacity) and
  warns from 80 % with what to do (backup, export, new profile for a new fiscal year).
- Products may carry an optional GTIN-8/12/13/14 barcode (GS1 check digit, unique per company, fixed at creation).
  Interop import matches barcode first, then code. Opening a schema v9 profile upgrades it to v10 after writing a
  verified copy to backups/pre-upgrade-v9-to-v10-*.sqlite. Older (v9) builds cannot open v10 profiles or backups.

### Tests

```bash
npm test                      # node --test --test-concurrency=1 test/*.test.mjs
npm run test:account-free     # subset that creates no accounts/credentials
```

All test data is synthetic (`*.local` / `example.com` addresses, temporary databases). Two launcher
tests execute the shipped Windows `.cmd` files and are skipped automatically on non-Windows platforms.
CI runs the full suite on Node 24 ([.github/workflows/ci.yml](.github/workflows/ci.yml)).

### Release notes

See [CHANGELOG.md](CHANGELOG.md). Full documentation index: [docs/README.md](docs/README.md).

### Contributing & security

See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md) and [CHANGELOG.md](CHANGELOG.md). Licensed under the [MIT License](LICENSE).

---

## Türkçe

### Nedir?

Zentra Finance küçük şirketler için tek makinede çalışan bir finans uygulamasıdır: şirket ve cariler,
satış/alış belgeleri, kasa ve banka hesapları, tahsilat/ödeme, stok, sipariş, iade, mutabakat, dönem
kapanışı, nakit akışı ve nakit karşılaştırma raporları. Her rapor kaynak yevmiye kaydına kadar izlenebilir.

Mali çekirdek kesin ondalıklı `BigInt` tutarlar (kayan nokta yok), dengeli çift taraflı yevmiye,
yalnız eklenebilen kayıtlar ve gerekçeli ters kayıt, idempotent komutlar, rol/şirket ayrımı, hash zincirli
audit kaydı ve yeni hedefe doğrulanmış yedek/geri yükleme kullanır.

### Mimari

- **Çalışma ortamı:** yalnız Node.js 24.15+. **Sıfır npm bağımlılığı**: bundler, build adımı veya native
  eklenti yok. Veri katmanı yerleşik `node:sqlite` (`DatabaseSync`), HTTP katmanı `node:http`.
- **`src/core/`**: alan servisleri (`service.mjs` komut, rol, doğrulama, audit, idempotency ve
  raporları yönetir; `schema.mjs` şema ve kayıtlı geçişleri içerir; güncel şema 10).
- **`src/server.mjs`**: yerel HTTP rotaları. **`public/`**: çerçevesiz, aynı kaynaklı arayüz.
- **`scripts/`**: başlatıcı, ilk yönetici kurulumu, yedek/geri yükleme ve doğrulama araçları.
- **`test/`**: `node:test` paketleri; `test/artifacts/` uyumluluk testleri için dondurulmuş tarihsel kaynaklar.

### Güvenlik modeli (tasarım gereği yerel)

- Sunucu **yalnız `127.0.0.1`** adresini dinler (varsayılan port `4326`, `FINANCE_PORT` ile
  değiştirilebilir) ve `Host` başlığı `127.0.0.1:<port>` / `localhost:<port>` olmayan istekleri reddeder.
- Normal başlangıçta demo hesap veya hazır parola yoktur. Boş profil, ilk yönetici oluşturulana kadar
  `FIRST_SETUP_REQUIRED` (çıkış kodu 77) ile kapanır.
- Normal çalışma tek kullanıcılıdır; birden fazla etkin hesaplı profil reddedilir (çıkış kodu 78).
- Parolalar `scrypt` ile saklanır; oturumlar çerez + CSRF belirteci kullanır.
- SQLite dosyası ve yedekler uygulama tarafından **şifrelenmez**; veri klasörünü işletim sistemi izinleri
  ve disk şifrelemesiyle koruyun. Ayrıntı: [SECURITY.md](SECURITY.md).

### Kurulum

```bash
git clone https://github.com/aliceinchainsz-hue/zentra-finance.git zentra-finance
cd zentra-finance
node --version   # >= 24.15.0 ve < 25 olmalı
```

Bağımlılık olmadığı için `npm install` gerekmez. Ayarlar ortam değişkenleriyle yapılır
([.env.example](.env.example): `FINANCE_PORT`, `FINANCE_DB`).

### Hızlı başlangıç

| Amaç | Linux / macOS | Windows (PowerShell) |
|---|---|---|
| Sentetik veriyle denemek | `npm run demo` | `npm run demo` |
| Gerçek profil oluşturmak | `npm run setup -- --profile ~/zentra-data` | `npm run setup -- --profile $HOME\zentra-data` |
| Bu profille başlatmak | `FINANCE_DB=~/zentra-data/finance.sqlite npm start` | `$env:FINANCE_DB="$HOME\zentra-data\finance.sqlite"; npm start` |

`npm run demo` işletim sisteminin geçici klasöründe atılabilir bir profil oluşturur, sentetik giriş bilgisini
yazar ve `http://127.0.0.1:4327` adresinde açar (`FINANCE_PORT` ile değiştirilebilir). Demo profiline gerçek
veri girmeyin. Boş profille `npm start` `FIRST_SETUP_REQUIRED` (çıkış kodu 77) ile durur ve `npm run setup` komutunu önerir.

### İlk yöneticiyi oluşturma

```bash
npm run setup -- --profile <yeni-profil-dizini>   # setup:first-admin ile aynı
```

`scripts/first-admin.mjs` yerel ve etkileşimlidir; parola yankısız girilir, argv/ortam değişkeniyle
verilmez. Profil dizini önceden bulunmamalı, üst dizin mevcut kullanıcıya ait ve özel olmalıdır.

### Çalıştırma

```bash
FINANCE_DB=<yeni-profil-dizini>/finance.sqlite npm start
# http://127.0.0.1:4326 adresini açın
```

### Yaşlandırma ve KDV özeti
- Cari bazında alacak/borç yaşlandırma (vadesi gelmemiş, 1-30, 31-60, 61-90, 90+ gün): GET /api/companies/:id/aging,
  ödeme sayfasındaki vadeli işlem takibinde de görünür.
- Aylık KDV özeti (391 hesaplanan, 191 indirilecek; ters kayıt ve iadeler dahil): GET /api/companies/:id/vat-summary,
  Raporlar -> "KDV özeti". Ayrıntı: [docs/API.md](docs/API.md).

### Kapasite ve barkod
- ZENTRA_CAPACITY_MIB (16-128, varsayılan 16) doğrulanan profil kapasitesini belirler; varsayılan ölçüme dayanır
  (npm run bench:verify). Kenar çubuğu "Kapasite: %N kullanıldı" gösterir (GET /api/companies/:id/capacity) ve
  %80'den itibaren ne yapılacağını söyleyerek uyarır (yedek, dışa aktarma, yeni mali yıl için yeni profil).
- Ürünlerde isteğe bağlı GTIN-8/12/13/14 barkod olabilir (GS1 kontrol hanesi, şirket içinde benzersiz, oluşturulurken
  sabitlenir). Interop içe aktarma önce barkodla, sonra kodla eşler. Şema v9 profili açıldığında önce
  backups/pre-upgrade-v9-to-v10-*.sqlite doğrulanmış kopyası yazılır, sonra v10'a yükseltilir. Eski (v9) sürümler
  v10 profil ve yedeklerini açamaz.

### Testler

```bash
npm test
```

Tüm test verileri sentetiktir. Gönderilen Windows `.cmd` başlatıcılarını çalıştıran iki test, Windows
dışındaki platformlarda otomatik olarak atlanır. CI, tam paketi Node 24 üzerinde çalıştırır.

### Sürüm notları

[CHANGELOG.md](CHANGELOG.md). Tüm belgelerin dizini: [docs/README.md](docs/README.md).

### Katkı ve güvenlik

[CONTRIBUTING.md](CONTRIBUTING.md) ve [SECURITY.md](SECURITY.md) dosyalarına bakın. Lisans: [MIT](LICENSE).

### Graphical first setup (desktop launcher)
On Windows, create a private, user-owned parent directory first. The profile itself must not exist yet. From the released code directory, a desktop shortcut can call:
```powershell
./start-desktop.cmd "C:\path\to\private-parent\Finance" 4371
```
The first run opens the short-lived local account form; choose your own user name and password. Once created, the launcher opens normal sign-in at 127.0.0.1:4371. It never resets an existing profile or creates a sample account. The ordinary terminal setup remains available. Closing the launcher stops its local server.
