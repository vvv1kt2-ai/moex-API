// Выгрузка код-ячеек ноутбуков в текст для ревью.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const nbs = ['РПС.ipynb', 'доходности индекса по составу.ipynb', 'спреды по доходности.ipynb', 'зобла.ipynb'];
mkdirSync('nb-dump', { recursive: true });

for (const nb of nbs) {
  const j = JSON.parse(readFileSync(nb, 'utf8'));
  let out = '';
  j.cells.forEach((c, i) => {
    const src = Array.isArray(c.source) ? c.source.join('') : c.source;
    out += `===== CELL ${i} (${c.cell_type}) =====\n${src}\n\n`;
  });
  const outName = 'nb-dump/' + nb.replace(/\.ipynb$/, '') + '.txt';
  writeFileSync(outName, out, 'utf8');
  console.log(`${nb}: ячеек ${j.cells.length} -> ${outName} (${out.length} симв)`);
}
