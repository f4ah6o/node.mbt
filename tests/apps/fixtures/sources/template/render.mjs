import { marked } from 'marked';
import postcss from 'postcss';

export function render(title) {
  const sheet = postcss.parse('h2 { color: navy; }', { from: 'theme.css' });
  return marked.parse('## ' + title + '\n') + sheet.toString();
}
