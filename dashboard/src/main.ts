import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { setupHttpClient } from './api/http';
import { useAppearanceStore } from './stores/appearance';
import { getLocale } from './i18n';
import './design/tokens.css';

const pinia = createPinia();
const app = createApp(App);
app.use(pinia);
app.use(router);

// Session Bearer + confirmation nonce + 401 handling (api/http.ts).
setupHttpClient();

// Material You palette from the stored seed + theme mode, before mount
// so the first paint already uses the right colors.
useAppearanceStore(pinia).init();
document.documentElement.lang = getLocale();

app.mount('#app');

// Splash exit (Android SplashScreen exit animation mapping): once the
// first route is ready, fade the splash out over duration-medium2
// (300ms, standard easing — inlined in index.html) and remove it.
// Never blocks: a hard timeout dismisses it even if routing stalls.
function dismissSplash() {
  const splash = document.getElementById('moa-splash');
  if (!splash || splash.classList.contains('is-leaving')) return;
  splash.classList.add('is-leaving');
  window.setTimeout(() => splash.remove(), 320);
}
router.isReady().then(() => requestAnimationFrame(dismissSplash));
window.setTimeout(dismissSplash, 2500);
