// The comments and reactions widget the Worker adds to share pages. Plain
// script, no dependencies; text goes in with textContent only. It uses the
// share page's own colors (CSS variables) and the visitor's language.

const STRINGS: Record<string, [string, string, string, string, string, string, string, string]> = {
  // title, name, body, send, empty, failed, anonymous, too many
  en: ['Comments', 'Your name (optional)', 'Write a comment…', 'Send', 'No comments yet.', 'Couldn’t send the comment. Try again.', 'Anonymous', 'Too many comments. Try again later.'],
  tr: ['Yorumlar', 'Adınız (isteğe bağlı)', 'Yorum yazın…', 'Gönder', 'Henüz yorum yok.', 'Yorum gönderilemedi. Yeniden deneyin.', 'Anonim', 'Çok fazla yorum gönderildi. Daha sonra yeniden deneyin.'],
  de: ['Kommentare', 'Dein Name (optional)', 'Kommentar schreiben …', 'Senden', 'Noch keine Kommentare.', 'Der Kommentar konnte nicht gesendet werden. Versuche es erneut.', 'Anonym', 'Zu viele Kommentare. Versuche es später erneut.'],
  fr: ['Commentaires', 'Votre nom (facultatif)', 'Écrire un commentaire…', 'Envoyer', 'Aucun commentaire pour l’instant.', 'Impossible d’envoyer le commentaire. Réessayez.', 'Anonyme', 'Trop de commentaires. Réessayez plus tard.'],
  es: ['Comentarios', 'Tu nombre (opcional)', 'Escribe un comentario…', 'Enviar', 'Aún no hay comentarios.', 'No se pudo enviar el comentario. Inténtalo de nuevo.', 'Anónimo', 'Demasiados comentarios. Inténtalo más tarde.'],
  'pt-BR': ['Comentários', 'Seu nome (opcional)', 'Escreva um comentário…', 'Enviar', 'Ainda não há comentários.', 'Não foi possível enviar o comentário. Tente novamente.', 'Anônimo', 'Comentários demais. Tente mais tarde.'],
  it: ['Commenti', 'Il tuo nome (facoltativo)', 'Scrivi un commento…', 'Invia', 'Ancora nessun commento.', 'Impossibile inviare il commento. Riprova.', 'Anonimo', 'Troppi commenti. Riprova più tardi.'],
  nl: ['Reacties', 'Je naam (optioneel)', 'Schrijf een reactie…', 'Versturen', 'Nog geen reacties.', 'Kan de reactie niet versturen. Probeer het opnieuw.', 'Anoniem', 'Te veel reacties. Probeer het later opnieuw.'],
  pl: ['Komentarze', 'Twoje imię (opcjonalnie)', 'Napisz komentarz…', 'Wyślij', 'Brak komentarzy.', 'Nie udało się wysłać komentarza. Spróbuj ponownie.', 'Anonim', 'Zbyt wiele komentarzy. Spróbuj później.'],
  ru: ['Комментарии', 'Ваше имя (необязательно)', 'Напишите комментарий…', 'Отправить', 'Комментариев пока нет.', 'Не удалось отправить комментарий. Попробуйте ещё раз.', 'Аноним', 'Слишком много комментариев. Попробуйте позже.'],
  uk: ['Коментарі', 'Ваше ім’я (необов’язково)', 'Напишіть коментар…', 'Надіслати', 'Коментарів ще немає.', 'Не вдалося надіслати коментар. Спробуйте ще раз.', 'Анонім', 'Забагато коментарів. Спробуйте пізніше.'],
  id: ['Komentar', 'Nama Anda (opsional)', 'Tulis komentar…', 'Kirim', 'Belum ada komentar.', 'Komentar tidak dapat dikirim. Coba lagi.', 'Anonim', 'Terlalu banyak komentar. Coba lagi nanti.'],
  vi: ['Bình luận', 'Tên của bạn (không bắt buộc)', 'Viết bình luận…', 'Gửi', 'Chưa có bình luận nào.', 'Không gửi được bình luận. Hãy thử lại.', 'Ẩn danh', 'Quá nhiều bình luận. Hãy thử lại sau.'],
  ja: ['コメント', 'お名前（任意）', 'コメントを書く…', '送信', 'まだコメントはありません。', 'コメントを送信できませんでした。もう一度お試しください。', '匿名', 'コメントが多すぎます。しばらくしてからお試しください。'],
  'zh-Hans': ['评论', '你的名字（可选）', '写评论…', '发送', '还没有评论。', '无法发送评论。请重试。', '匿名', '评论过多。请稍后再试。'],
  'zh-Hant': ['留言', '你的名字（選填）', '撰寫留言…', '傳送', '尚無留言。', '無法傳送留言。請再試一次。', '匿名', '留言過多。請稍後再試。'],
  ko: ['댓글', '이름(선택 사항)', '댓글 쓰기…', '보내기', '아직 댓글이 없습니다.', '댓글을 보내지 못했습니다. 다시 시도하세요.', '익명', '댓글이 너무 많습니다. 나중에 다시 시도하세요.'],
};

export const WIDGET_LANGUAGES = Object.keys(STRINGS);

export const WIDGET_JS = `(() => {
  'use strict';
  const root = document.getElementById('aktar-feedback');
  if (!root || root.dataset.ready) return;
  root.dataset.ready = '1';
  const page = root.dataset.page || '';
  const S = ${JSON.stringify(STRINGS)};
  const pick = () => {
    for (const raw of navigator.languages || [navigator.language || 'en']) {
      const l = String(raw);
      if (S[l]) return l;
      const base = l.split('-')[0];
      if (base === 'zh') return /Hant|TW|HK|MO/i.test(l) ? 'zh-Hant' : 'zh-Hans';
      if (base === 'pt') return 'pt-BR';
      if (S[base]) return base;
    }
    return 'en';
  };
  const lang = pick();
  const T = S[lang];
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const style = el('style');
  style.textContent = '#aktar-feedback{max-width:720px;margin:28px auto 40px;padding:0 16px;font:15px/1.5 var(--ui,system-ui,sans-serif);color:var(--ink,#111)}' +
    '#aktar-feedback .af-r{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}' +
    '#aktar-feedback .af-r button{font:inherit;border:1px solid var(--line,#ddd);background:var(--surf,#fff);color:inherit;border-radius:999px;padding:4px 12px;cursor:pointer}' +
    '#aktar-feedback .af-r button[aria-pressed=true]{border-color:var(--acc,#2563eb)}' +
    '#aktar-feedback h2{font-size:17px;margin:0 0 12px}' +
    '#aktar-feedback .af-c{border-top:1px solid var(--line,#ddd);padding:10px 0}' +
    '#aktar-feedback .af-m{color:var(--muted,#666);font-size:13px}' +
    '#aktar-feedback .af-b{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:2px}' +
    '#aktar-feedback form{display:grid;gap:8px;margin-top:14px}' +
    '#aktar-feedback input,#aktar-feedback textarea{font:inherit;color:inherit;background:var(--surf,#fff);border:1px solid var(--line,#ddd);border-radius:8px;padding:8px 10px}' +
    '#aktar-feedback textarea{min-height:84px;resize:vertical}' +
    '#aktar-feedback .af-s{justify-self:start;font:inherit;border:0;border-radius:8px;padding:8px 16px;background:var(--acc,#2563eb);color:var(--on-acc,#fff);cursor:pointer}' +
    '#aktar-feedback .af-s:disabled{opacity:.6;cursor:default}' +
    '#aktar-feedback .af-e{color:var(--bad,#b91c1c);font-size:13px}' +
    '#aktar-feedback .af-h{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}';
  document.head.appendChild(style);
  const api = '/_aktar/v1/feedback';
  const post = (path, body) => fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const when = (at) => { try { return new Date(at * 1000).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return ''; } };
  const commentNode = (c) => {
    const box = el('div', 'af-c');
    const meta = el('div', 'af-m');
    meta.textContent = (c.name || T[6]) + ' \\u00b7 ' + when(c.at);
    box.appendChild(meta);
    box.appendChild(el('div', 'af-b', c.body));
    return box;
  };
  fetch(api + '?page=' + encodeURIComponent(page)).then((r) => (r.ok ? r.json() : null)).then((data) => {
    if (!data) return;
    if (data.reactions) {
      const bar = el('div', 'af-r');
      const counts = data.reactions;
      for (const emoji of data.emoji || []) {
        const b = el('button');
        b.type = 'button';
        b.setAttribute('aria-pressed', 'false');
        const paint = () => { b.textContent = emoji + (counts[emoji] ? ' ' + counts[emoji] : ''); };
        paint();
        b.addEventListener('click', () => {
          if (b.getAttribute('aria-pressed') === 'true') return;
          b.setAttribute('aria-pressed', 'true');
          post('/reaction', { page, emoji }).then((r) => (r.ok ? r.json() : null)).then((res) => {
            if (res && res.reactions) { Object.assign(counts, res.reactions); paint(); }
          }).catch(() => {});
        });
        bar.appendChild(b);
      }
      root.appendChild(bar);
    }
    if (!data.comments) return;
    root.appendChild(el('h2', null, T[0]));
    const list = el('div');
    const empty = el('div', 'af-m', T[4]);
    if (data.comments.length === 0) list.appendChild(empty);
    for (const c of data.comments) list.appendChild(commentNode(c));
    root.appendChild(list);
    const form = el('form');
    const name = el('input');
    name.maxLength = 40; name.placeholder = T[1]; name.setAttribute('aria-label', T[1]); name.autocomplete = 'nickname';
    const body = el('textarea');
    body.maxLength = 1000; body.required = true; body.placeholder = T[2]; body.setAttribute('aria-label', T[2]);
    const trap = el('input', 'af-h');
    trap.name = 'website'; trap.tabIndex = -1; trap.autocomplete = 'off'; trap.setAttribute('aria-hidden', 'true');
    const note = el('div', 'af-e');
    const send = el('button', 'af-s', T[3]);
    send.type = 'submit';
    form.append(name, body, trap);
    let token = '';
    let widget = null;
    if (data.turnstileSiteKey) {
      const box = el('div');
      form.appendChild(box);
      window.aktarTurnstileReady = () => {
        widget = window.turnstile.render(box, { sitekey: data.turnstileSiteKey, language: lang.toLowerCase(), callback: (t) => { token = t; } });
      };
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=aktarTurnstileReady';
      s.async = true;
      document.head.appendChild(s);
    }
    form.append(note, send);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      note.textContent = '';
      send.disabled = true;
      post('/comment', { page, name: name.value, body: body.value, turnstile: token, website: trap.value })
        .then((r) => r.json().then((res) => ({ status: r.status, res })))
        .then(({ status, res }) => {
          if (status === 201 && res.comment) {
            if (empty.parentNode) empty.remove();
            list.appendChild(commentNode(res.comment));
            body.value = '';
          } else if (status !== 200) {
            note.textContent = status === 429 ? T[7] : T[5];
          }
        })
        .catch(() => { note.textContent = T[5]; })
        .finally(() => {
          send.disabled = false;
          token = '';
          if (widget !== null && window.turnstile) window.turnstile.reset(widget);
        });
    });
    root.appendChild(form);
  }).catch(() => {});
})();
`;
