# Pontos e rebotes de jogador da NBA (shadow)

**Objetivo:** descobrir, sem dinheiro, se dá para ganhar no mercado de jogador que o tipster Azulão usa. As tips saem
no Telegram junto das outras tips shadow. Nada aqui chega a `/record-tip` nem ao auto-bet.

## Abordagens consideradas

- **Modelo próprio com preço da Pinnacle (escolhida):** mede CLV e serve para qualquer casa, pela odd mínima.
- Copiar o Azulão: 69 props liquidadas, −7,9u. Descartada.
- Comparar casas: auge e SuperBT não entregam odd de jogador ao bot. A SuperBT ficou 9,4% abaixo do preço justo em
  69 linhas de "mais".

## Partes

- **Linhas:** `lib/pinnacle-snapshot-store.js` guarda as props que já vinham nas chamadas do basquete, como sport
  `nba_props` (home = jogador, away = estatística, `parent_id` = jogo). Assistências e bolas de 3 só são gravadas.
- **Histórico:** `lib/nba-player-stats.js` lê o box score da ESPN para `nba_player_games` (migration 152).
- **Modelo:** `lib/nba-props-model.js`: minutos × produção por minuto × adversário, com binomial negativa.
- **Tip, resultado e fechamento:** `lib/nba-props.js`, no cron `nba_props` (15 min).

## Regras da tip

- 1u fixa, EV de 5% a 25%, odd de 1,50 a 3,00, até 4 h antes do jogo.
- Uma por jogador e no máximo 3 por jogo.
- Sem tip se o jogador está na lista de lesões ou se falta um colega de rotação (24+ min).
- Quem não joga = void. O CLV é traduzido para a linha da tip quando a Pinnacle move a linha.

## Prova (`node scripts/nba-props-eval.js`)

Ajuste em 2025-26 e teste em 2026-27, sempre só com jogos anteriores. Log-loss, menor é melhor:

| Temporada | Mercado | n | Modelo | Média da temporada |
|---|---|---|---|---|
| 2025-26 | pontos | 15.513 | 0,6915 | 0,7185 |
| 2025-26 | rebotes | 15.513 | 0,6835 | 0,6966 |
| 2026-27 | pontos | 4.359 | 0,6882 | 0,6976 |
| 2026-27 | rebotes | 4.359 | 0,6813 | 0,6905 |

Isso prova que o modelo é melhor que a média simples, não que ganha da Pinnacle: não há histórico de linhas de jogador
antes de 29/12/2026. Na primeira leitura (33 linhas de pontos), o modelo deu 5,1 pontos percentuais a menos que a
Pinnacle para o "mais", então a maioria das tips de pontos tende a ser "menos".

**Decisão:** olhar CLV e ROI por mercado × lado × faixa de odd com 100+ tips liquidadas. Segmento com n<20 não decide.
