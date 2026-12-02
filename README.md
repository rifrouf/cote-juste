# Cote Juste

Application mobile (PWA) d'aide à la décision pour les paris football : probabilités calculées scientifiquement, **cote minimale à exiger** sur ParionsSport (FDJ), actualités des équipes, suivi de vos paris. 100 % gratuit : aucune API payante, aucun serveur à louer.

> Aide à la décision uniquement. Aucun modèle ne garantit de gain ; les paris comportent des risques (endettement, dépendance). Joueurs Info Service : 09 74 75 13 13.

## Ce que fait l'application

| Écran | Contenu |
|---|---|
| **Matchs** | Matchs à venir de 16 championnats européens, probabilités 1/N/2 et cote FDJ minimale pour chaque issue |
| **Détail d'un match** | 10 marchés (1N2, double chance, ±2,5 buts, les deux équipes marquent). Vous tapez la cote FDJ, l'app calcule l'espérance de gain et la mise conseillée. Trois modes : *Normal*, *Cote boostée*, *Freebet* (meilleure conversion du freebet en argent réel). Bouton « + combiné ». On y trouve aussi la forme (xG), les confrontations, les actualités (absences signalées) et la comparaison modèle/marché |
| **Aujourd'hui** | En tête, le **Plan de gain** : vous indiquez vos bonus (1er pari remboursé en freebet ou en argent, freebet offert) et l'app donne l'étape du jour, avec le match, le pari chez le bookmaker du bonus et les couvertures chez vos autres bookmakers (même gain quel que soit le résultat). Elle demande ensuite le résultat, enchaîne sur la conversion du freebet et tient le bilan. Ensuite, l'**assistant** du jour (aujourd'hui / demain / 3 jours) : 1) **les paris du jour**, chaque cote Winamax/Betclic/Unibet/PMU/NetBet supérieure au juste prix de Pinnacle, le plus probable en premier, avec le bookmaker, la cote minimale, la mise, les chances et le « pourquoi » (ou « ne misez pas » s'il n'y a rien) ; 2) **à vérifier sur ParionsSport**, la cote FDJ minimale à exiger ; un **vérificateur de cote boostée** (match, issue, cote boostée → verdict et mise immédiats) ; 3) **le ticket le plus sûr** pour une cote visée (1,5 à 10), simple ou combiné, avec sa vraie probabilité et son espérance, à copier en un geste et à ajouter au suivi ; 4) le combiné perso, les freebets et les boosts. Les paris se placent à la main sur ParionsSport : la FDJ interdit les robots |
| **Suivi** | Journal de paris réglé automatiquement avec les résultats (combinés compris), bénéfice, ROI, limite de perte mensuelle, export/import |
| **Méthode** | Résultats du backtest : précision, calibration, rentabilité réelle des stratégies, classement de force des équipes |
| **Réglages** | Bankroll, marge de sécurité, fraction de Kelly, mise maximale, limite mensuelle |

Vos réglages, cotes tapées et paris restent **sur votre téléphone** (stockage local du navigateur). Rien n'est envoyé ailleurs.

## La méthode, en clair

1. **Données gratuites** : [football-data.co.uk](https://www.football-data.co.uk) (4 saisons de résultats, xG, cotes d'une dizaine de bookmakers dont Pinnacle et la bourse Betfair, matchs à venir) et Google Actualités (RSS) pour les absences.
2. **Deux estimations de probabilité** :
   - **Modèle Dixon-Coles** : force d'attaque/défense par équipe, avantage du terrain, matchs récents pondérés (demi-vie 400 jours, réglée par backtest), xG mélangés aux buts quand ils existent, correction des petits scores.
   - **Marché « sharp »** : cotes Pinnacle ou Betfair dont la marge est retirée par la méthode *power*. Celle-ci corrige le biais des outsiders, et c'est le backtest qui l'a départagée de la méthode proportionnelle.
3. **Backtest walk-forward** (≈ 12 800 matchs, 2024 → aujourd'hui) : le modèle est réajusté chaque semaine avec les seuls matchs passés. Le poids modèle/marché est choisi sur la 1ʳᵉ moitié de la période et la rentabilité est mesurée sur la 2ᵉ.
4. **Cote minimale FDJ** = cote juste × (1 + marge de sécurité). Un pari n'est conseillé que si la cote FDJ est au-dessus.
5. **Mise** : quart de Kelly, plafonné à 2 % de la bankroll, sans martingale.

### Résultats honnêtes (30/11/2026)

- Précision (log loss, plus bas = mieux) : hasard 1,099 · modèle 1,009 (1,011 avant réglage) · **marché 0,986**. Le marché sharp est meilleur dans les 16 championnats : le poids optimal du modèle est 0 %, donc l'app suit le marché et utilise le modèle comme second avis.
- Calibration excellente : quand l'app annonce 30 %, l'issue arrive environ 30 % du temps.
- Rentabilité : même en prenant la meilleure cote du marché, les résultats oscillent autour de zéro selon la période. Avec la cote moyenne, les occasions sont rarissimes. **Aucun avantage durable n'est prouvé.**

### Audit du 02/12/2026 : test à la cote de clôture (CLV)

`predictor/clv_study.py` (recalculé à chaque backtest, affiché dans l'onglet Méthode) teste la règle de l'assistant (« cote d'un bookmaker au-dessus du juste prix ») avec Bet365 et Bwin comme substituts des bookmakers français. Le juge est la CLV : cote prise × probabilité juste à la clôture − 1.

- Référence **Pinnacle** : quel que soit l'avantage affiché (+3 %, +5 %, +13 %), il vaut **≈ 0 % à la clôture**. Les paris sont au juste prix, sans avantage prouvé.
- Référence **bourse Betfair d'avant-match** (football-data, seule source depuis 2025-26, qui ne publie plus Pinnacle) : les « bonnes affaires » à +5 % et plus **perdent environ 8 % à la clôture**. Elle n'est donc plus utilisée pour conseiller.
- La méthode *power* reste la meilleure (log loss) face à la méthode proportionnelle et à celle de Shin.

Conséquences dans l'app : un conseil (✅, mise) exige **Pinnacle relevé en même temps** que les bookmakers français, marché par marché (±2,5 buts : Pinnacle ±2,5 obligatoire), **moins de 36 h avant le match**, et **un seul pari par match**. La CLV du Suivi compare chaque pari au **dernier prix Pinnacle relevé après lui** : c'est l'indicateur à suivre (une centaine de paris suffit à se faire une idée). Seul gain démontré : la conversion des bonus et freebets.

### Étude approfondie des stratégies (02/12/2026, 18 536 matchs 2023-2026)

| Stratégie | Résultat |
|---|---|
| Tout jouer par tranche de cote (Bet365) | perd toujours : −0,5 % (cote < 1,3) à −21 % (cote > 5) ; les gros favoris perdent le moins |
| Biais domicile / nul / extérieur / ±2,5 buts | tous perdants (−3 % à −11 %) |
| Régression xG (équipes « malchanceuses ») | −8 % de ROI, CLV −9 % |
| Cote Bet365/Bwin > juste prix Pinnacle | CLV ≈ 0 % : aucun avantage |
| Meilleur prix de tout le marché (colonne Max) > Pinnacle | CLV +1,2 % à +3,7 % : petit avantage réel, qui demande des dizaines de bookmakers |
| Bookmaker resté à l'ancien prix après une forte baisse Pinnacle | CLV +7 % à +14 % : le vrai avantage, mais il faut des relevés toutes les quelques minutes (offre payante) |

D'où le **Plan de gain** (bonus couverts), seul gain fiable avec les bookmakers français.

## Ce que font les professionnels, et ce que l'app en reprend

| Méthode des pros | Dans l'app |
|---|---|
| Modèles de prix sur données payantes (compos, joueurs) | Hors de portée gratuitement. Le marché sert de référence (le backtest montre qu'il bat notre modèle) |
| Comparer chaque bookmaker à un consensus « sharp » (méthode Kaunitz 2017) | « À jouer » : prix réel de vos bookmakers contre la probabilité sans marge |
| Arbitrage (surebets) | Détecteur automatique sur vos 5 bookmakers + cotes FDJ saisies. Rarissime en France : le taux de retour aux joueurs y est plafonné par la loi |
| Conversion des bonus et freebets en couvrant ailleurs (*matched betting*) | « Convertir un freebet » : mises de couverture calculées, environ 50 % de la valeur du freebet en gain garanti, quel que soit le résultat |
| Kelly fractionnaire + plafond d'exposition du portefeuille | 1/4 Kelly, 2 % maximum par pari, 10 % maximum pour tous les paris simultanés |
| Suivi de la CLV (cote obtenue contre dernière cote avant le match) | CLV par pari et CLV moyenne dans Suivi : l'indicateur le plus fiable qu'une méthode fonctionne |

## Mettre l'application en ligne (gratuit, une seule fois)

1. Créez un compte sur [github.com](https://github.com) (gratuit).
2. Créez un dépôt **public** vide, par exemple `cote-juste` (sans README).
3. Envoyez ce dossier sur le dépôt (depuis `C:\Projets\sports-prediction-platform`) :

   ```powershell
   git add -A
   ```
   ```powershell
   git commit -m "Cote Juste v2"
   ```
   ```powershell
   git branch -M main
   ```
   ```powershell
   git remote add origin https://github.com/VOTRE-PSEUDO/cote-juste.git
   ```
   ```powershell
   git push -u origin main
   ```

4. Sur GitHub : **Settings → Pages → Source : GitHub Actions**.
5. Onglet **Actions** → « Mise à jour des prédictions » → **Run workflow** (≈ 3 min).
6. L'app est en ligne sur `https://VOTRE-PSEUDO.github.io/cote-juste/`. Ouvrez cette adresse sur le téléphone, puis :
   - **Android (Chrome)** : menu ⋮ → « Installer l'application » ;
   - **iPhone (Safari)** : Partager → « Sur l'écran d'accueil ».

Ensuite tout est automatique : GitHub recalcule les prédictions chaque jour vers 6 h, 12 h, 15 h et 19 h (heure de Paris ; GitHub peut décaler ces horaires), même si votre PC est éteint. Un « commit » vide est fait le 1ᵉʳ du mois pour que GitHub ne mette pas en pause les tâches planifiées.

À savoir : sur un compte gratuit, la page est publique. Elle ne contient que des prédictions ; vos paris restent sur votre téléphone.

## Cotes automatiques Winamax, Betclic, Unibet, PMU, NetBet (optionnel, gratuit)

Les cotes de ces opérateurs agréés ANJ viennent de [The Odds API](https://the-odds-api.com), dont l'offre gratuite donne 500 crédits par mois. Le même relevé récupère aussi **Pinnacle** et la **bourse Betfair** (jusqu'à 10 bookmakers comptent pour une seule région, donc sans crédit supplémentaire) : leur prix sans marge, relevé chaque jour, sert de référence pour juger les cotes françaises (méthode Kaunitz), au lieu des cotes football-data publiées deux fois par semaine. ParionsSport n'est disponible dans aucune API : ses cotes restent à saisir.

1. Créez une clé gratuite sur the-odds-api.com (bouton *Get API key*, offre *Starter / Free*). La clé arrive par email.
2. Sur GitHub : **Settings → Secrets and variables → Actions → New repository secret**. Nom : `ODDS_API_KEY`, valeur : la clé.
3. Onglet **Actions** → « Mise à jour des prédictions » → **Run workflow**.

Budget : 2 crédits par championnat relevé (1N2, ±2,5 buts). L'endpoint gratuit `/events` indique quels championnats jouent dans les 30 h : seuls ceux-là sont relevés, au plus toutes les 6 h, dans une enveloppe quotidienne calculée sur les crédits restants du mois (les jours calmes laissent plus pour le week-end ; 10 crédits gardés en réserve). Les pushes de code ne dépensent rien. La **NBA** est relevée aussi (vainqueur du match seulement : 1 crédit) : sans modèle, la probabilité est le prix sans marge de Pinnacle, et l'assistant propose un pari NBA uniquement si une cote française la dépasse, aux mêmes règles que le football ; ces paris se règlent à la main dans Suivi (Gagné / Perdu). Chaque *Run workflow* manuel relève les 8 championnats et la NBA (17 crédits). Le relevé s'arrête de lui-même avant d'épuiser le quota. Pour changer les championnats, ajoutez dans le workflow la variable `ODDS_API_LEAGUES` (ex. `F1,E0,SP1,I1,D1`) : moins de ligues, c'est aussi moins de crédits. Dans l'app, cochez dans **Réglages → Mes bookmakers** ceux où vous avez un compte.

## Utilisation sur le PC

```powershell
cd C:\Projets\sports-prediction-platform
```
```powershell
.venv\Scripts\python.exe -m pip install -r requirements.txt
```
```powershell
.venv\Scripts\python.exe -m predictor.build
```
```powershell
.venv\Scripts\python.exe -m http.server 8765 --directory site
```

Puis ouvrez http://localhost:8765. Options de `predictor.build` : `--skip-backtest` (réutilise le dernier backtest, plus rapide) et `--no-news` (pas d'actualités).

Tests :

```powershell
.venv\Scripts\python.exe -m pytest -q
```

## Structure

```
predictor/
  config.py    championnats, saisons, paramètres du modèle
  data.py      téléchargement + lecture des CSV football-data.co.uk (cache local)
  model.py     modèle Dixon-Coles (pondération temporelle, xG, rho)
  market.py    cotes ↔ probabilités (méthode power), espérance, Kelly
  backtest.py  backtest walk-forward, calibration, stratégies
  news.py      actualités Google News RSS, détection des absences
  schedule.py  calendrier ESPN des 8 prochains jours + rapprochement des noms d'équipes
  odds_api.py  cotes Winamax/Betclic/Unibet/PMU/NetBet + Pinnacle/Betfair (The Odds API, budget et cache)
  clv_study.py test de la règle de l'assistant à la cote de clôture (CLV)
  build.py     orchestre tout et écrit site/data/*.json
  icons.py     génère les icônes de l'app
site/          application web (HTML/CSS/JS sans dépendance, installable, hors-ligne)
tests/         tests hors-ligne (données synthétiques)
.github/workflows/update.yml   mise à jour quotidienne + publication GitHub Pages
```

## Limites connues

- **Matchs « modèle seul »** (pas encore de cote de référence) : l'app affiche des probabilités indicatives mais **aucun ✅ ni mise**. Sur les tests, les « bons paris » repérés par le modèle seul perdent environ 18 %. Dès que des cotes existent (football-data, ou la médiane des bookmakers français avec la clé The Odds API), les conseils reviennent.
- **Âge des cotes de référence** : football-data les relève à la publication du fichier (mardi ou vendredi). L'app affiche cette date et prévient au-delà de 2 jours : une blessure annoncée depuis n'y est pas intégrée.

- **Cotes FDJ** : aucune source gratuite et autorisée ne les fournit, il faut donc les saisir. Le scraping de ParionsSport est exclu. Leur marge habituelle est estimée à environ 12 % (bookmakers français mesurés le 01/12/2026 : 10 à 14 %), soit une espérance typique d'environ −11 % par pari : l'app l'affiche (« FDJ ~ ») et les ✅ y viennent presque uniquement des cotes boostées.
- **Matchs à venir** : football-data.co.uk ne publie les affiches (avec cotes) qu'environ deux fois par semaine, le mardi et le vendredi. Les matchs des 8 prochains jours viennent donc aussi du calendrier public d'ESPN : gratuit, sans clé, mais non officiel, donc susceptible de changer. Tant que leurs cotes ne sont pas publiées, ces matchs sont marqués « cotes à venir · modèle seul ». Les noms d'équipes sont rapprochés automatiquement (126/126 matchs vérifiés, aucune erreur) ; un nom inconnu fait ignorer le match plutôt que risquer une confusion.
- **Actualités** : ce sont des titres de presse filtrés par mots-clés, pas une liste officielle des absents. Google peut limiter les requêtes ; l'app continue alors sans actualités.
- **Coupes d'Europe et coupes nationales** : non couvertes, puisque la forme est calculée sur le championnat seul.
- **Basketball** : prévu dans une phase 2, si une source gratuite fiable (avec cotes) est trouvée.

L'ancienne version (FastAPI/PostgreSQL/Celery) est sauvegardée dans `C:\Projets\sports-prediction-platform_backup_20261130_b`.
