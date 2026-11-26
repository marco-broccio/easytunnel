## Scarica EasyTunnel {{VERSION}}

| Sistema | File |
|---|---|
| 🪟 **Windows** | [EasyTunnel-Setup.exe](https://github.com/marco-broccio/easytunnel/releases/download/{{VERSION}}/EasyTunnel-Setup.exe) |
| 🍎 **macOS** (Intel e Apple Silicon) | [EasyTunnel-mac.dmg](https://github.com/marco-broccio/easytunnel/releases/download/{{VERSION}}/EasyTunnel-mac.dmg) |
| 🐧 **Ubuntu / Debian** | [EasyTunnel.deb](https://github.com/marco-broccio/easytunnel/releases/download/{{VERSION}}/EasyTunnel.deb) |
| 🐧 **Altre distribuzioni Linux** | [EasyTunnel.AppImage](https://github.com/marco-broccio/easytunnel/releases/download/{{VERSION}}/EasyTunnel.AppImage) |

### Primo avvio

L'app non è firmata con un certificato a pagamento, quindi il sistema chiede una conferma **solo la prima volta**.

- **Windows** — doppio clic sul file. Se compare *"Windows ha protetto il PC"*: **Ulteriori informazioni → Esegui comunque**. L'installazione non richiede permessi di amministratore.
- **macOS** — apri il `.dmg` e trascina EasyTunnel in *Applicazioni*. Al primo avvio macOS la blocca: vai in **Impostazioni di Sistema → Privacy e sicurezza**, scorri in basso e clicca **Apri comunque**.
- **Ubuntu / Debian** — doppio clic sul `.deb` (si apre il Centro software) oppure `sudo apt install ./EasyTunnel.deb`.
- **AppImage** — tasto destro → Proprietà → *Consenti l'esecuzione come programma*, poi doppio clic. Su Ubuntu 22.04+ serve `sudo apt install libfuse2t64`.

### Aggiornamenti

- **Windows, Ubuntu/Debian (.deb) e AppImage**: l'app scarica da sola le nuove versioni e propone *Riavvia e aggiorna* (con il `.deb` il sistema chiede la password del computer).
- **macOS**: l'app avvisa quando esce una nuova versione; clicca *Scarica* e reinstalla. Tunnel e impostazioni vengono mantenuti.
