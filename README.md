# EasyTunnel

App desktop (macOS, Linux, Windows) per registrare e gestire **tunnel SSH**: permette allo sviluppatore in locale
di raggiungere DB e servizi (es. Oracle esterni) che altrimenti sarebbero raggiungibili solo dai server di Test o Produzione.

```
 Il tuo PC                      Server Test/Prod                Destinazione
 localhost:15210  ──SSH──►  utente@test-server:22  ──►  db-oracle.interno:1521
                    (opz. via jump host / bastion)
```

## Download

**[⬇ Scarica l'ultima versione](https://github.com/marco-broccio/easytunnel/releases/latest)**

| Sistema | File |
|---|---|
| Windows | [EasyTunnel-Setup.exe](https://github.com/marco-broccio/easytunnel/releases/latest/download/EasyTunnel-Setup.exe) |
| macOS (Intel e Apple Silicon) | [EasyTunnel-mac.dmg](https://github.com/marco-broccio/easytunnel/releases/latest/download/EasyTunnel-mac.dmg) |
| Ubuntu / Debian | [EasyTunnel.deb](https://github.com/marco-broccio/easytunnel/releases/latest/download/EasyTunnel.deb) |
| Altre distribuzioni Linux | [EasyTunnel.AppImage](https://github.com/marco-broccio/easytunnel/releases/latest/download/EasyTunnel.AppImage) |

**Primo avvio** (l'app non ha certificati a pagamento, quindi serve una conferma una sola volta):

- **Windows**: se compare *"Windows ha protetto il PC"* → **Ulteriori informazioni → Esegui comunque**. Non servono permessi di amministratore.
- **macOS**: trascina EasyTunnel in *Applicazioni*; al primo avvio vai in **Impostazioni di Sistema → Privacy e sicurezza → Apri comunque**.
- **Ubuntu**: doppio clic sul `.deb`, oppure `sudo apt install ./EasyTunnel.deb`.
- **AppImage**: rendila eseguibile (tasto destro → Proprietà → *Consenti l'esecuzione*); su Ubuntu 22.04+ serve `sudo apt install libfuse2t64`.

Su Windows, Ubuntu (`.deb`, chiede la password del computer) e con l'AppImage gli aggiornamenti si scaricano da soli e si installano con *Riavvia e aggiorna*; su macOS l'app avvisa e apre la pagina di download.

## Funzionalità

- **Gestione tunnel**: crea, modifica, duplica, elimina; ambienti (Test / Produzione / Sviluppo / Altro), ricerca e filtri.
- **Autenticazione**: chiave SSH (con passphrase), password (anche keyboard-interactive) o SSH agent.
- **Jump host / bastion** opzionale (equivalente a `ssh -J`).
- **Destinazioni di riserva (failover)**: fino a 5 host alternativi per tunnel. Se la destinazione in uso non risponde
  entro 4 secondi si passa alla successiva (prima del timeout tipico dei client, es. Oracle a 10 s); la riserva resta in
  uso anche dopo una riconnessione e la principale viene ricontrollata in background ogni 5 minuti.
  Il client usa sempre lo stesso indirizzo locale.
  Con **Incolla stringa Oracle (TNS)** si importa direttamente un descrittore `ADDRESS_LIST` (es. i CMAN CINECA) e l'app
  genera la stringa di connessione locale da usare nella propria applicazione.
- **Test connessione** prima di salvare: verifica autenticazione e raggiungibilità della destinazione dal server.
- **Stato in tempo reale**: connesso, in connessione, riconnessione (con countdown), errore; uptime, connessioni e traffico.
- **Notifiche di sistema** su connessione, disconnessione/caduta ed errori (configurabili, toast in-app se la finestra è in primo piano).
- **Riconnessione automatica** con backoff esponenziale (1s → 30s), keepalive SSH, riconnessione al risveglio dal sospensione.
  Gli errori non recuperabili (credenziali errate, porta locale occupata, chiave host cambiata) non vengono ritentati.
- **Icona nella barra di sistema** con stato aggregato (grigio / verde / arancio / rosso) e menu per attivare i singoli tunnel.
- **Impostazioni**: avvio all'accesso, avvio ridotto nella tray, apertura automatica dei tunnel marcati "Auto",
  chiusura nella tray, tentativi massimi, keepalive, notifiche, tema (sistema / scuro / chiaro).
- **Aggiornamenti automatici** da GitHub Releases (controllo all'avvio e ogni 6 ore, disattivabile).
- **Import / export** delle definizioni (senza credenziali) per condividerle col team; copia del comando `ssh` equivalente.

## Sicurezza

- Password e passphrase cifrate con il portachiavi del sistema (Keychain, DPAPI, libsecret/KWallet) tramite `safeStorage`
  e **mai** inviate all'interfaccia né incluse negli export. Se su Linux non è disponibile un portachiavi l'app lo segnala.
- Verifica delle chiavi host *trust-on-first-use*: un cambio di chiave blocca la connessione (protezione MITM);
  le impronte sono gestibili da Impostazioni → Sicurezza.
- I tunnel ascoltano di default solo su `127.0.0.1`.
- Renderer isolato (`contextIsolation`, `sandbox`, CSP restrittiva, niente Node nel renderer).
- Nessuna dipendenza dal binario `ssh` di sistema: il motore usa [ssh2](https://github.com/mscdex/ssh2) (puro JS),
  quindi il comportamento è identico su tutti i sistemi operativi.

## Sviluppo

Requisiti: Node.js 20+.

```bash
npm install
```

```bash
npm start
```

```bash
npm test
```

`npm test` esegue uno smoke test end-to-end del motore (server SSH locale + finto DB): traffico attraverso il tunnel,
riconnessione automatica, porta occupata, disconnessione e blocco su chiave host cambiata.

Altri comandi: `npm run dev` (apre i DevTools), `npm run check` (controllo sintassi), `npm run icons` (rigenera le icone).
La variabile `EASYTUNNEL_DATA_DIR` permette di usare una cartella dati alternativa.

## Pubblicare una nuova versione

Le build per Windows, macOS e Linux e la Release su GitHub sono automatiche
([workflow](.github/workflows/release.yml)). Basta aggiornare la versione e inviare il tag:

```bash
npm version patch
```

```bash
git push --follow-tags
```

`npm version patch` porta la versione da 1.0.0 a 1.0.1 (usa `minor` per 1.1.0, `major` per 2.0.0), crea il commit e il tag `v1.0.1`.
Dopo qualche minuto la Release compare su GitHub con tutti gli installer, e le app già installate la trovano da sole.
L'avanzamento si segue nella scheda **Actions** del repository.

### Build locale (facoltativa)

```bash
npm run dist:linux
```

Produce `dist/EasyTunnel.AppImage` e `dist/EasyTunnel.deb`. La build macOS richiede un Mac; quella Windows è affidabile su Windows:
per questo i rilasci passano da GitHub Actions.

L'app non è firmata con certificati a pagamento: su Windows compare l'avviso di SmartScreen e su macOS va autorizzata
una volta da *Impostazioni di Sistema → Privacy e sicurezza*. Per lo stesso motivo su macOS l'aggiornamento non può
installarsi da solo: l'app avvisa e apre la pagina di download.

## Struttura

```
src/main/main.js           ciclo di vita app, finestra, IPC, notifiche
src/main/tunnelManager.js  motore tunnel (ssh2): connessione, forwarding, retry, verifica host key
src/main/store.js          configurazione, segreti cifrati, host conosciuti
src/main/tray.js           icona e menu nella barra di sistema
src/main/autostart.js      avvio all'accesso (login items macOS/Windows, XDG autostart Linux)
src/main/updater.js        aggiornamenti automatici (electron-updater, GitHub Releases)
src/preload.js             API sicura esposta al renderer
src/renderer/              interfaccia (HTML/CSS/JS senza build step)
scripts/                   generazione icone, smoke test
```

Dati salvati in: `~/.config/EasyTunnel` (Linux), `~/Library/Application Support/EasyTunnel` (macOS),
`%APPDATA%\EasyTunnel` (Windows).
