"""Build docs/ (served by GitHub Pages) from src/. Run after every change in src/."""
import hashlib, pathlib, re
here = pathlib.Path(__file__).resolve().parent
src, out = here / 'src', here / 'docs'
out.mkdir(exist_ok=True)
rd = lambda n: (src / n).read_text(encoding='utf8')
wr = lambda n, s: (out / n).write_text(s, encoding='utf8')
body = rd('body.html')
mark = re.search(r'<svg viewBox="0 0 100 100".*?</svg>', body, re.S).group(0)
wr('icon.svg', mark.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '))
wr('app.js', rd('github-db.js') + rd('app.js'))
wr('style.css', rd('pre.css') + rd('style.css') + rd('login.css'))
wr('robots.txt', 'User-agent: *\nDisallow: /\n')
wr('.nojekyll', '')
# Content hash in the URL: a published fix reaches the browser on a plain reload
ver = lambda n: hashlib.sha256((out / n).read_bytes()).hexdigest()[:8]
csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src https://api.github.com; base-uri 'none'; form-action 'none'"
wr('index.html', f'''<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="{csp}">
<title>Pult eCom</title>
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
<link rel="stylesheet" href="style.css?v={ver('style.css')}">
</head>
<body>
{body}<div id="login" hidden><form id="lform"><div class="mark">{mark}</div><h2>Pult eCom</h2><p class="soft">Вставь токен GitHub с доступом к базе. Он останется только в этом браузере.</p><label>Токен<input id="ltok" type="password" autocomplete="current-password" spellcheck="false" required></label><p id="lerr" role="alert"></p><button class="btn main" id="lgo">Войти</button></form></div>
<script src="app.js?v={ver('app.js')}"></script>
</body>
</html>
''')
