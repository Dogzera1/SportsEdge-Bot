'use strict';
// "Coletar dados" button of every /edge lab. The server runs the lab's syncs in the background (lib/lab-collect);
// this shows each step until the run ends, also when the page is opened in the middle of one.
// Uses the page's el() and csLoadWeek(), valLoadWeek() / valPrefetch() from val-lab.js, dotaLoadWeek() from dota-lab.js.

const LAB_COLLECT_POLL_MS = 3000;
const LAB_COLLECT_MARK = { waiting: '·', running: '…', ok: '✓', skipped: '–', failed: '✗' };
const LAB_COLLECT = {
  draftLab: { lab: 'lol' },
  dotaLab: { lab: 'dota', onDone: () => dotaLoadWeek() },
  csLab: { lab: 'cs', onDone: () => csLoadWeek() },
  valLab: { lab: 'val', onStart: () => valPrefetch(), onDone: () => valLoadWeek() },
  tennisLab: { lab: 'tennis' },
};

function labCollectShow(ui, run) {
  ui.btn.disabled = run.running;
  ui.btn.textContent = run.running ? 'Coletando…' : '⬇ Coletar dados';
  ui.out.replaceChildren(
    ...run.steps.map(s => el('span', { class: s.state },
      `${LAB_COLLECT_MARK[s.state]} ${s.label}${s.note ? ': ' + s.note : ''}`)),
    run.finishedAt ? `terminou às ${new Date(run.finishedAt).toLocaleTimeString('pt-BR',
      { hour: '2-digit', minute: '2-digit' })}` : '');
}

function labCollectFail(ui, message) {
  ui.btn.disabled = false;
  ui.btn.textContent = '⬇ Coletar dados';
  ui.out.replaceChildren(el('span', { class: 'failed' }, 'Falha na coleta: ' + message));
}

async function labCollectCall(ui, method) {
  try {
    const d = await (await fetch('/api/lab-collect?lab=' + ui.lab, { method })).json();
    if (!d.ok) { labCollectFail(ui, d.error); return; }
    if (!d.run) return;
    labCollectShow(ui, d.run);
    if (d.run.running) {
      ui.watching = true;
      setTimeout(() => labCollectCall(ui, 'GET'), LAB_COLLECT_POLL_MS);
    } else if (ui.watching) {
      ui.watching = false;
      if (ui.onDone) ui.onDone();
    }
  } catch (e) { labCollectFail(ui, e.message); }
}

async function csCollectHltv(out) {
  try {
    const d = await (await fetch('/api/cs-hltv-collect', { method: 'POST' })).json();
    out.replaceChildren(!d.ok ? el('span', { class: 'failed' }, 'Falha ao abrir a coleta HLTV: ' + d.error)
      : d.opened ? 'Abri uma janela do Claude Code que coleta a HLTV pelo seu Chrome (~30 min). Se a HLTV pedir '
        + 'captcha, resolva no Chrome e avise na janela. No fim, feche a janela e recarregue esta página.'
        : 'A janela da coleta HLTV já está aberta. Feche-a para começar outra.');
  } catch (e) { out.replaceChildren(el('span', { class: 'failed' }, 'Falha: ' + e.message)); }
}

for (const [id, cfg] of Object.entries(LAB_COLLECT)) {
  const header = document.querySelector(`#${id} .dl-header`);
  const close = header.querySelector('button');
  const ui = { ...cfg, watching: false, btn: el('button', { class: 'btn' }, '⬇ Coletar dados'),
    out: el('div', { class: 'lab-collect' }) };
  ui.btn.addEventListener('click', () => {
    ui.btn.disabled = true;
    if (ui.onStart) ui.onStart();
    labCollectCall(ui, 'POST');
  });
  // The close button carries margin-left:auto; the first button of the group takes it over.
  close.style.marginLeft = '';
  ui.btn.style.marginLeft = 'auto';
  close.before(ui.btn);
  header.after(ui.out);
  if (id === 'csLab') {
    const note = el('div', { class: 'lab-collect' });
    const hltv = el('button', { class: 'btn' }, '⬇ Coletar HLTV');
    hltv.addEventListener('click', () => csCollectHltv(note));
    close.before(hltv);
    ui.out.after(note);
  }
  labCollectCall(ui, 'GET');
}
