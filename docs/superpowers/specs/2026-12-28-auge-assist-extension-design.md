# Extensão "Auge Assist" — plano (v2, aprovada em 28/12; etapa 1 construída)

**v3 (28/12):** a pedido do user, já avisado de que as regras da auge proíbem, o painel lê a odd, o placar e o minuto do
jogo escolhido na aba aberta. Só com "Ler da tela" ligado, um jogo por vez, a cada 5 s; não grava o que lê, não clica, não
preenche cupom, não chama o servidor da auge nem se esconde. Também marca quais jogos da lista do painel estão na tela,
e nesse modo nada é digitado. Prioridade do user: CS.

**CS ao vivo:** parte do fechamento da Pinnacle (série e cada mapa) e usa mapas e rounds lidos da tela
(`lib/cs-live-estimate.js`). Em 47 séries Bo3: esperado 15,0/11,5/9,9/10,6 para 2-0/2-1/1-2/0-2, real 17/8/8/14. No meio do
mapa não vê lado nem dinheiro e não há dados para testar: o painel marca a conta como grosseira. Jogo que a Pinnacle não
tem aparece na lista só com as odds e a margem da auge. Trechos abaixo que dizem "não lê a página" valem para a v2.

**v2 (28/12):** a v1 foi aprovada antes de lermos as regras da auge. Elas proíbem coletar dados do site com programas, o
que barra o coletor ao vivo e a leitura da página. A v2 não toca no site: o user digita a odd. As análises do /edge
entram no painel.

## Objetivo

Ajudar o user a só apostar na auge quando houver motivo medido para isso, e descobrir se esse motivo existe.
Uma extensão não cria lucro: ela mostra o preço justo, barra aposta ruim e registra tudo. O lucro depende de achar um
segmento em que a auge pague acima do justo. Hoje não há nenhum comprovado.

## Ponto de partida (medido)

- 28/12: 2.997 seleções pré-jogo da auge contra o justo da Pinnacle. Mediana −8,0%; 32 (1,1%) pagam o justo ou mais;
  15 (0,5%) pagam +3% ou mais, e parte disso costuma ser linha velha ou mercado trocado (auditoria de 21/12).
- R$ 1.000 apostados sem critério a −8% custam em média R$ 80.
- Notícia pré-jogo: a auge não demora a reagir de forma aproveitável (testado 21–25/12).
- CS ao vivo: 91 tips, −8,3u, com preço de referência que podia ter até 15 min.
- Ao vivo a Pinnacle chega com ~15 min de atraso: não serve de referência. O feed ao vivo da auge responde em
  segundos, mas as regras proíbem coletá-lo.

## De onde o lucro poderia vir (hipóteses, da mais à menos plausível)

1. **Odds turbinadas e promoções.** A casa paga acima do normal de propósito. A página inicial da auge tem a seção
   "Odds turbinadas" (visto em 28/12). Falta saber as regras (rollover, valor máximo) e se ficam acima do justo.
2. **Exagero ao vivo.** A odd reage demais a um gol ou a uma sequência de rounds. Nunca medido na auge.
3. **Preço isolado fora do lugar no pré-jogo.** Cerca de 1% das seleções; precisa provar que não é erro de leitura.

## Regras da auge (lidas em 28/12, auge.bet/terms, versão 1.0)

- Proíbem "usar qualquer software que intercepte ou colete informações do ou através do Serviço" e recuperar informação
  com "robô, spider ou outro mecanismo automatizado". Citam também raspagem de tela.
- Punição prevista: encerrar a conta sem aviso e cancelar ou anular apostas.
- Consequência: sem coletor do feed ao vivo e sem extensão que leia a página.
- A mesma regra alcança o que já existe: a leitura do feed pré-jogo pelo bot e o robô em simulação, que usa a conta.

## Caminhos considerados

| | Como é | A favor | Contra |
|---|---|---|---|
| **A. Painel lateral, odd digitada (recomendado)** | Painel do Chrome ao lado da auge; fala só com o servidor local | Não coleta nada da auge; reusa modelos, /edge e histórico | O user digita a odd |
| B. Extensão que lê a página | Lê times e odds da tela | Mais rápida | Proibida pelas regras; põe conta e apostas em risco |
| C. Só uma aba no /edge | Sem extensão | Mais simples | Exige alternar entre duas janelas |

## O que aparece na tela

```
KOMANDA x EA Copenhagen            pré-jogo
Vencedor: KOMANDA
  odd na auge: [1.69]   justo 1.84   → -8%   NÃO APOSTAR
  preço de referência: Pinnacle, há 4 min
▸ Análise do CS Lab: mapas, forma, confronto direto
[ Anotar no papel ]   [ Anotar aposta feita ]
Hoje: 2 anotadas · -1u · limite -3u
```

(números ilustrativos)

| Selo | Quando |
|---|---|
| NÃO APOSTAR | odd abaixo do justo |
| SEM REFERÊNCIA | sem preço confiável ou preço velho; nunca vira sinal verde |
| SÓ PAPEL | odd acima do justo num segmento ainda não aprovado |
| PASSA | odd acima do justo num segmento que passou no critério da etapa 4 |

## Partes

**Extensão (Chrome, Manifest V3)**
- Painel lateral próprio, com permissão só para `127.0.0.1:3000`. Sem permissão para o domínio da auge.
- O user escolhe o jogo numa lista vinda da Pinnacle e digita a odd (ao vivo, também o placar).
- Não lê a página, não clica, não preenche cupom.

**Análises do /edge no painel**

| Esporte | O que entra | Rota que já existe |
|---|---|---|
| CS | mapas, forma, histórico, confronto | `/api/cs-match-analyze` |
| Valorant | dados da partida | `/api/val-match` |
| Dota 2 | partida, draft e draft ao vivo | `/api/dota-match-analyze`, `/api/dota-draft-analyze`, `/api/dota-live-draft` |
| LoL | partida e draft | `/api/lol-match-analyze`, `/api/lol-draft-analyze` |
| Tênis | chances por superfície, games e sets | `/api/tennis-match-analyze` |

- São contexto: explicam o jogo, mas não mudam o selo. Nenhum desses modelos mostrou bater a Pinnacle nos testes.
- Futebol e basquete não têm lab: entram só com o preço justo da Pinnacle.
- O painel mostra um resumo e um link para a análise completa no /edge.

**Servidor**
- `GET /auge-assist/quote`: identifica o jogo e devolve justo, idade do preço, diferença e selo.
  Reusa `fair-close`, `devig` e os modelos do /edge.
- `POST /auge-assist/journal`: grava anotação (papel ou real) com odd, horário, placar, justo e valor.
- `lib/local-request-guard` recusa hoje origem estranha: liberar só o ID fixo desta extensão, só nessas duas
  rotas e nas de análise listadas acima.
- Tabela nova `manual_bets` (migration → exige OK). Liquidação e CLV pelos caminhos que já existem.

**Preço justo**
- Pré-jogo: Pinnacle sem margem, com idade máxima de 20 min (cópia de 15 + coleta).
- Ao vivo: ponto de partida no fechamento da Pinnacle, atualizado pelo placar. Futebol: `football-live-model`.
  CS: corrida de rounds até 13. Tudo ao vivo nasce como SÓ PAPEL.
- Ficam fora: jogos de IA, 1x1, 2x2, e-sim e exibições.

**Freios**
- Valor fixo de 1u (R$ 5), uma aposta por jogo, limite de perda diária (sugestão: 3u).
- Limite atingido: a extensão para de mostrar PASSA até o dia seguinte. Sem aumentar valor para recuperar.

## Conta ao vivo do futebol (28/12)

`lib/football-live-fair.js`: fechamento da Pinnacle (1X2 e total) → gols esperados → minuto e placar da ESPN. Curva de
gols medida em 7.227 jogos de ago-nov; teste em 512 jogos de 13 a 27/12. Chances de 44% e 85% aconteceram em 43% e
82% das vezes. Sem estimativa com expulsão, nos acréscimos finais ou com placar em dúvida. O teste foi contra
resultados, não contra odds ao vivo: não prova lucro. Vale só para papel.

Jogos que a ESPN não cobre: a lista traz os que a Pinnacle precificou antes do início e o user digita placar, minuto e
expulsão; após 3 min sem atualizar, o painel para de julgar. Sem 1X2 na Pinnacle, parte do handicap (mesmo erro em 436
jogos: 0,6981 contra 0,6977 aos 60').

## Etapas

| # | Entrega | Como saber que terminou |
|---|---|---|
| 1 | **Painel pré-jogo**: jogo, odd digitada, selo, anotação no papel e análises do /edge | 50 consultas conferidas à mão, sem time, linha ou mercado trocado |
| 2 | **Odds turbinadas**: anotar cada uma e comparar com o justo | 30 anotadas, com regras e valor máximo |
| 3 | **Ao vivo no papel**: futebol e mapas 1 e 2 de CS, com placar digitado | 100 jogos anotados com regra definida antes |
| 4 | **Julgamento** por segmento, em jogos fora da amostra que gerou a ideia | Critério abaixo |
| 5 | **Real pequeno**, só nos segmentos aprovados | Teste de saque feito antes |

O código de cada etapa é rápido; o calendário é ditado pela coleta. Etapas 2 a 4 levam semanas.

## Critério para liberar dinheiro (etapa 4)

Por segmento (esporte × mercado × faixa de odd × pré/ao vivo), todos juntos:
- pelo menos 100 jogos distintos;
- pré-jogo: CLV na odd da auge com intervalo de 95% inteiro acima de zero;
- ao vivo, onde não há fechamento: lucro no papel com intervalo de 95% acima de zero, usando a odd que o user
  ainda viu na tela **depois** da resposta do painel. Pode exigir bem mais de 100 jogos;
- resultado repetido num segundo período;
- correção pelo número de segmentos testados (senão um deles passa por sorte).

**Parada:** se até 28/02/2027 nenhum segmento passar, a conclusão é que não há lucro a tirar ali com este método. A
extensão fica só como freio, ou é desligada.

## Riscos

- **Casa sem autorização no Brasil** (checado em 21/12): saque recusado não tem a quem reclamar. Fazer um saque pequeno
  antes de qualquer depósito maior e rechecar a situação legal antes da etapa 5.
- **Limitação de conta:** casas costumam reduzir limites de quem ganha. Não haverá recurso para esconder a extensão.

## Fora do escopo

Leitura ou coleta automática da auge, clique ou aposta automática, preenchimento de cupom, ocultação da extensão, múltiplas, outras casas.

## Precisa de OK antes de construir

Tabela `manual_bets` (migration) e a exceção na trava local.
