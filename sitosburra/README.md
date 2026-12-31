# Contatore per 3 iPhone

Web app pensata per **iPhone** con:
- **Primo accesso solo con nome** (niente email o password), salvato permanentemente sul dispositivo (`localStorage` + cookie a lunga durata + `IndexedDB`).
- **Massimo 3 utenti**, uno per iPhone, con nomi unici e colore personale fisso.
- **Pulsante `+1` tattile** con il tuo nome e conteggio personale in tempo reale.
- **Classifica sempre visibile** sopra al pulsante, aggiornata istantaneamente tra tutti i 3 dispositivi tramite **Supabase Realtime**.
- **Nessun tasto Annulla / Reset / Logout** lato app per evitare errori o imbrogli.
- **Supporto offline leggero**: se la rete cade momentaneamente, i tocchi restano in coda e vengono salvati appena torna connessione.

---

## 1. Provare subito in locale (modalità demo)

Finché non inserisci le chiavi in `config.js`, il sito funziona automaticamente in **modalità demo locale** (i dati restano solo su quel browser).

Da questa cartella puoi avviare un server locale veloce con Python:

```powershell
python -m http.server 8080
```

Poi apri `http://localhost:8080` nel browser.

---

## 2. Configurare Supabase (gratis, realtime tra 3 iPhone)

1. Vai su [supabase.com](https://supabase.com) e crea un account/progetto gratuito.
2. Nel progetto, apri **SQL Editor** → **New query**.
3. Copia e incolla tutto il contenuto di [`supabase-schema.sql`](./supabase-schema.sql) e premi **Run**.
   - Crea le tabelle (`players` pubblica senza segreti, `player_devices` privata inaccessibile ai client con hash SHA-256 del token).
   - Imposta le 3 funzioni sicure (`get_my_player`, `register_player`, `increment_player`) e il limite massimo di **3 utenti**.
   - Abilita **Supabase Realtime** sulla tabella `players`.
4. Vai in **Project Settings** → **API Keys** (o **API**) e copia:
   - **Project URL** (`https://xxxx.supabase.co`)
   - **Publishable key** (`sb_publishable_...`) oppure la legacy **anon public** key (`eyJ...`)
5. Apri [`config.js`](./config.js) e incolla i due valori:

```js
window.APP_CONFIG = {
  SUPABASE_URL: "https://xxxx.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_..."
};
```

> **Sicurezza**: la Publishable/Anon Key è pensata per stare nel frontend. I browser possono solo leggere la classifica e chiamare la funzione `+1` sul **proprio** token dispositivo; non possono modificare punteggi altrui né cancellare o resettare dati.

---

## 3. Pubblicare il sito online (gratis, 1 minuto)

Puoi trascinare l'intera cartella su uno di questi servizi gratuiti (nessuna build richiesta):
- **Netlify Drop**: [app.netlify.com/drop](https://app.netlify.com/drop) — trascina la cartella e ottieni subito un link `https://...`
- **GitHub Pages** oppure **Vercel** (deploy statico diretto).

---

## 4. Aggiungere alla schermata Home su iPhone (consigliato!)

1. Apri il link `https://...` su **Safari** su ciascuno dei 3 iPhone.
2. La prima volta inserisci il tuo nome e premi **Inizia**.
3. Tocca l'icona **Condividi** → **Aggiungi alla schermata Home**.

Farlo ha due vantaggi importanti:
- Si apre a tutto schermo come una vera app nativa (con la propria icona `+1`).
- Evita che Safari svuoti la memoria locale dopo giorni di inattività, così il dispositivo **continua a ricordarti per sempre**.

---

## Gestione admin (opzionale)

Se mai dovesse servire liberare uno slot (es. qualcuno ha cambiato iPhone o ha svuotato i dati di Safari), puoi modificare o eliminare la riga direttamente da **Supabase → Table Editor → `players`**.
