const { norm } = require('./utils');

function tennisSxNameLike(a, b) {
  const clean = (s) => {
    let n = norm(String(s || ''));
    for (const suf of ['gaming', 'esports', 'team', 'club', 'academy', 'gg', 'esport']) {
      if (n.endsWith(suf) && n.length > suf.length + 3) n = n.slice(0, -suf.length);
    }
    return n;
  };
  const na = clean(a);
  const nb = clean(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  if (na.length >= 6 && nb.length >= 6) {
    if (na.startsWith(nb.slice(0, 6)) || nb.startsWith(na.slice(0, 6))) {
      // 2026-05-14: tennis first-name collision. "Federico Cina" e "Federico
      // Arnaboldi" colidiam aqui porque startsWith 6-char captura só primeiro
      // nome. Audit prod tip#3011 false-positive matchou row Tunis Quali errada.
      // Quando ambos são "First Last" (têm espaço), exigir também que sobrenome
      // match (último token). Esports team names (sem espaço pós-clean) não
      // afetados — "lng" === "lng" cai em exact match acima.
      const hasSpaceA = String(a || '').includes(' ');
      const hasSpaceB = String(b || '').includes(' ');
      if (!hasSpaceA || !hasSpaceB) return true;
      const lastA = norm(String(a).trim().split(/\s+/).pop() || '');
      const lastB = norm(String(b).trim().split(/\s+/).pop() || '');
      if (!lastA || !lastB) return true;
      return lastA === lastB || lastA.includes(lastB) || lastB.includes(lastA);
    }
  }
  return false;
}

/**
 * Extrai o sobrenome de um nome de tenista, lidando com formatos:
 * - "First Last"     → "Last"
 * - "Last, First"    → "Last"
 * - "J. Last"        → "Last"
 * - "J.Last"         → "Last"   (inicial colada ao sobrenome)
 */
function extractSurname(name) {
  const s = String(name || '').trim();
  // "Last, First" → sobrenome é a parte antes da vírgula
  const commaIdx = s.indexOf(',');
  if (commaIdx > 0) return s.slice(0, commaIdx).trim();
  // "X.LastName" → inicial colada (sem espaço)
  const abbrMatch = s.match(/^[A-Za-z]\.([A-Za-z]{3,})$/);
  if (abbrMatch) return abbrMatch[1];
  // "First Last" / "F. Last" → último token
  const tokens = s.split(/\s+/).filter(Boolean);
  return tokens.length ? tokens[tokens.length - 1] : s;
}

/**
 * Normaliza "Last, First" → "First Last" para comparações de substring.
 */
function normalizeNameOrder(name) {
  const s = String(name || '').trim();
  const commaIdx = s.indexOf(',');
  if (commaIdx <= 0) return s;
  return `${s.slice(commaIdx + 1).trim()} ${s.slice(0, commaIdx).trim()}`;
}

function _givenName(display) {
  const toks = normalizeNameOrder(display).split(/\s+/).filter(Boolean);
  return toks.length >= 2 ? norm(toks[0]) : '';
}

function _givenNamesConflict(a, b) {
  const set = (x) => String(x || '').split(/[\s,]+/).filter(Boolean).map(norm).sort().join(' ');
  if (set(a) === set(b)) return false; // "Zheng Qinwen" = "Qinwen Zheng" (order varies by source)
  const ga = _givenName(a), gb = _givenName(b);
  return !!ga && !!gb && !ga.startsWith(gb) && !gb.startsWith(ga);
}

function tennisSinglePlayerNameMatch(displayA, displayB) {
  if (tennisSxNameLike(displayA, displayB)) return true;
  const na = norm(displayA);
  const nb = norm(displayB);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 5 && nb.length >= 5 && (na.includes(nb) || nb.includes(na))) return true;

  // Tenta também com nomes normalizados para "First Last"
  const normA = norm(normalizeNameOrder(displayA));
  const normB = norm(normalizeNameOrder(displayB));
  if (normA.length >= 5 && normB.length >= 5 && (normA.includes(normB) || normB.includes(normA))) return true;

  // Siblings (Zverev, Williams, Pliskova, Cerundolo) share the surname: a first name or initial on both
  // sides that does not agree is another player, so the surname fallbacks below must not apply.
  if (_givenNamesConflict(displayA, displayB)) return false;

  // Compara sobrenomes (lida com "Last, First", "J.Sinner", "J. Sinner")
  const surnameA = norm(extractSurname(displayA));
  const surnameB = norm(extractSurname(displayB));
  if (surnameA.length >= 4 && surnameA === surnameB) return true;

  // 2026-05-25: token-reversal 2-token. WTA Chinese names + algumas fontes
  // gravam "Last First" sem vírgula (ex tip "Qinwen Zheng" vs source
  // "Zheng Qinwen"). Set-equality cobre sem false positives ("John Smith"
  // vs "David Smith" não bate pq tokens diferentes).
  const tA = String(displayA || '').trim().split(/\s+/).filter(Boolean).map(t => norm(t));
  const tB = String(displayB || '').trim().split(/\s+/).filter(Boolean).map(t => norm(t));
  if (tA.length === 2 && tB.length === 2 && tA[0].length >= 2 && tA[1].length >= 2) {
    const sA = [...tA].sort();
    const sB = [...tB].sort();
    if (sA[0] === sB[0] && sA[1] === sB[1]) return true;
  }

  // Fallback: último token (lógica original)
  const la = tA.length ? tA[tA.length - 1] : '';
  const lb = tB.length ? tB[tB.length - 1] : '';
  return la.length >= 4 && lb.length >= 4 && la === lb;
}

function _splitDoublesPair(name) {
  return String(name || '').split('/').map(s => s.trim()).filter(Boolean);
}

function tennisPairMatchesPlayers(p1, p2, t1, t2) {
  // Singles match (mais comum)
  const singles = (tennisSinglePlayerNameMatch(p1, t1) && tennisSinglePlayerNameMatch(p2, t2))
    || (tennisSinglePlayerNameMatch(p1, t2) && tennisSinglePlayerNameMatch(p2, t1));
  if (singles) return true;

  // 2026-05-13: doubles support. Tips WTA/ATP doubles stored como
  // "P1 / P2 vs P3 / P4". Singles matcher acima trata composite string
  // como um nome só e falha. Aqui split e match partner-by-partner em
  // ambas direções (team_p1 vs team_t1 OU team_p1 vs team_t2).
  const p1Parts = _splitDoublesPair(p1);
  const p2Parts = _splitDoublesPair(p2);
  const t1Parts = _splitDoublesPair(t1);
  const t2Parts = _splitDoublesPair(t2);
  const isDoubles = p1Parts.length >= 2 || p2Parts.length >= 2
    || t1Parts.length >= 2 || t2Parts.length >= 2;
  if (!isDoubles) return false;

  const teamMatch = (pParts, tParts) => {
    if (pParts.length === 0 || pParts.length !== tParts.length) return false;
    const used = new Array(tParts.length).fill(false);
    for (const pn of pParts) {
      let found = false;
      for (let i = 0; i < tParts.length; i++) {
        if (!used[i] && tennisSinglePlayerNameMatch(pn, tParts[i])) {
          used[i] = true;
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  };

  return (teamMatch(p1Parts, t1Parts) && teamMatch(p2Parts, t2Parts))
      || (teamMatch(p1Parts, t2Parts) && teamMatch(p2Parts, t1Parts));
}

/**
 * 2026-05-06: Detecta caso ambíguo onde sobrenome de p1 e t1/t2 são idênticos
 * (e.g. "Cerundolo F." vs "Cerundolo J.M." em mesma chave). Caller deve abortar
 * o match em vez de chutar. Retorna true quando NÃO há disambiguation possível
 * via initial/given name.
 */
function tennisAmbiguousSurnameMatch(displayA, displayB) {
  if (!displayA || !displayB) return false;
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
  const tokensA = String(displayA).trim().split(/\s+/).filter(Boolean);
  const tokensB = String(displayB).trim().split(/\s+/).filter(Boolean);
  if (tokensA.length < 2 || tokensB.length < 2) return false;
  // Ambos têm sobrenome igual (último token >=4 chars) MAS first/initial diferentes
  const lastA = norm(tokensA[tokensA.length - 1]);
  const lastB = norm(tokensB[tokensB.length - 1]);
  if (lastA.length < 4 || lastA !== lastB) return false;
  const firstA = norm(tokensA[0]);
  const firstB = norm(tokensB[0]);
  // Se primeiros tokens diferentes (>=1 char distinct), é caso ambíguo (irmãos / pais).
  // Não conta inicial (J. Cerundolo vs J.M. Cerundolo poderia matchear; cuidado).
  if (firstA && firstB && firstA[0] !== firstB[0]) return true;
  return false;
}

module.exports = { tennisSinglePlayerNameMatch, tennisPairMatchesPlayers, tennisAmbiguousSurnameMatch };
