# Postawienie gry na stalym serwerze

Gra to zwykly proces Node (`server.js`) - serwuje pliki z `public/` i trzyma polaczenia
WebSocket. Potrzebny jest hosting, ktory pozwala procesowi dzialac caly czas. Hostingi
"serverless" (Vercel, Netlify, Cloudflare Pages) **nie nadaja sie** - nie utrzymuja
polaczen WebSocket.

W repo jest `Dockerfile`, wiec kazda z ponizszych platform zbuduje projekt bez
dodatkowej konfiguracji. `server.js` czyta port ze zmiennej `PORT`, ktora platformy
ustawiaja same - nic nie trzeba zmieniac.

## Co wybrac

| Platforma | Koszt | Zawsze wlaczone | Wdrozenie z telefonu |
|---|---|---|---|
| **Zeabur** | darmowe, 5 USD kredytu/mies., bez karty | usypia po bezczynnosci, budzi sie przy wejsciu (kilka sekund) | tak - podpiete repo GitHub |
| **Railway** | 5 USD/mies. (w tym 5 USD zuzycia) | tak | tak - podpiete repo GitHub |
| **Fly.io** | rozliczenie za zuzycie, male maszyny to okolo 2-3 USD/mies. | tak (mozna wylaczyc auto-stop) | wymaga CLI z komputera |
| **Render** | darmowy plan usypia po 15 min i nie gwarantuje WebSocketow; plan platny od 7 USD/mies. | tylko na platnym | tak |
| **Oracle Cloud Always Free** | darmowe bezterminowo | tak | jednorazowa konfiguracja przez SSH, wymaga karty do weryfikacji |
| **VPS** (np. Hetzner) | okolo 4 EUR/mies. | tak | jednorazowa konfiguracja przez SSH |

Ceny i limity darmowych planow zmieniaja sie czesto - warto zerknac na cennik przed
zalozeniem konta.

**Na start**: Zeabur, bo jest za darmo i bez karty. Jesli usypianie zacznie przeszkadzac,
przesiadka na Railway to kilka minut.

## Zeabur (darmowe, wszystko z przegladarki w telefonie)

1. Wejdz na zeabur.com i zaloguj sie przez GitHub.
2. *Create Project* → *Deploy New Service* → *Git* → wybierz repozytorium `statki`.
3. Zeabur wykryje `Dockerfile` i zbuduje obraz. Nie ustawiaj `PORT` recznie.
4. W zakladce *Networking* / *Domain* wygeneruj domene (np. `statki.zeabur.app`).
5. Otworz ten adres na telefonie - to jest link, ktory rozsylasz graczom.

Kazdy push na `main` przebudowuje serwis automatycznie.

## Railway (5 USD/mies., bez usypiania)

1. railway.com → logowanie przez GitHub.
2. *New Project* → *Deploy from GitHub repo* → `statki`.
3. Railway zbuduje z `Dockerfile`. W *Settings → Networking* kliknij *Generate Domain*.
4. Adres `*.up.railway.app` dziala od razu, z HTTPS.

## Wlasny serwer (VPS albo Oracle Cloud Always Free)

Na maszynie z Dockerem:

```sh
git clone https://github.com/zmariusz963/statki.git
cd statki
docker build -t statki .
docker run -d --restart always -p 8080:8080 --name statki statki
```

Aktualizacja: `git pull && docker build -t statki . && docker restart statki`.

Bez Dockera, przez systemd (`/etc/systemd/system/statki.service`):

```ini
[Unit]
Description=Statki
After=network.target

[Service]
WorkingDirectory=/opt/statki
Environment=PORT=8080
ExecStart=/usr/bin/node server.js
Restart=always
User=statki

[Install]
WantedBy=multi-user.target
```

Przed HTTPS postaw proxy (Caddy wystarczy w dwoch linijkach i sam zalatwia certyfikat):

```
statki.twojadomena.pl {
    reverse_proxy localhost:8080
}
```

Caddy przekazuje WebSockety bez dodatkowej konfiguracji. W nginx trzeba dopisac
`proxy_set_header Upgrade $http_upgrade;` oraz `proxy_set_header Connection "upgrade";`.

## O czym pamietac

- **HTTPS jest potrzebny**, zeby na telefonie dzialal Service Worker i instalacja jako
  aplikacja (PWA). Wszystkie platformy z tabeli daja HTTPS od reki.
- **Pokoje zyja w pamieci procesu.** Restart serwera (wdrozenie, wybudzenie po
  uspieniu) konczy trwajace partie. Nie wdrazaj w trakcie gry.
- **Usypianie a gra w toku**: klient wysyla ping co 20 sekund, a serwer co 30, wiec
  dopoki ktos gra, ruch na polaczeniu powinien utrzymac serwis przy zyciu. Uspienie
  grozi dopiero przy pustym pokoju.
- **Pamiec**: 512 MB spokojnie wystarcza - proces trzyma tylko plansze i floty.
