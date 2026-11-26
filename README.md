# EasyTunnel

App desktop (macOS, Linux, Windows) per registrare e gestire **tunnel SSH**: permette allo sviluppatore in locale
di raggiungere DB e servizi (es. Oracle esterni) che altrimenti sarebbero raggiungibili solo dai server di Test o Produzione.

```
 Il tuo PC                      Server Test/Prod                Destinazione
 localhost:15210  ──SSH──►  utente@test-server:22  ──►  db-oracle.interno:1521
                    (opz. via jump host / bastion)
```

## Funzionalità

- **Gestione tunnel**: crea, modifica, duplica, elimina; ambienti (Test / Produzione / Sviluppo / Altro), ricerca e filtri.
- **Autenticazione**: chiave SSH (con passphrase), password (anche keyboard-interactive) o SSH agent.
- **Jump host / bastion** opzionale (equivalente a `ssh -J`).
- **Destinazioni di riserva (failover)**: fino a 5 host alternativi per tunnel. Ogni connessione prova la destinazione
  in uso e, se non risponde, le altre nell'ordine; il client usa sempre lo stesso indirizzo locale.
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

## Build dei pacchetti

```bash
npm run dist:linux
```

```bash
npm run dist:win
```

```bash
npm run dist:mac
```

Output in `dist/`: AppImage (Linux), installer NSIS e portable (Windows), .dmg e .zip (macOS).

Su Ubuntu 22.04+ le AppImage richiedono `libfuse2` (`sudo apt install libfuse2t64`, o `libfuse2` sulle versioni
precedenti); in alternativa si avvia con `./EasyTunnel-1.0.0.AppImage --appimage-extract-and-run`.
Per generare anche il pacchetto `.deb` aggiungere `"deb"` a `build.linux.target` e un campo `homepage` in `package.json`.
La build macOS va eseguita su un Mac (e per la distribuzione serve firma/notarizzazione Apple);
la build Windows è più affidabile su Windows.

## Struttura

```
src/main/main.js           ciclo di vita app, finestra, IPC, notifiche
src/main/tunnelManager.js  motore tunnel (ssh2): connessione, forwarding, retry, verifica host key
src/main/store.js          configurazione, segreti cifrati, host conosciuti
src/main/tray.js           icona e menu nella barra di sistema
src/main/autostart.js      avvio all'accesso (login items macOS/Windows, XDG autostart Linux)
src/preload.js             API sicura esposta al renderer
src/renderer/              interfaccia (HTML/CSS/JS senza build step)
scripts/                   generazione icone, smoke test
```

Dati salvati in: `~/.config/EasyTunnel` (Linux), `~/Library/Application Support/EasyTunnel` (macOS),
`%APPDATA%\EasyTunnel` (Windows).
