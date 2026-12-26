import { AudioEngine } from './audio-engine.js';
import { setupEffectsScreen } from './ui.js';
import { setupRecorderScreen } from './recorder.js';
import { setupVocalScreen } from './vocal-remover.js';

const screens = {
  home: document.getElementById('screen-home'),
  effects: document.getElementById('screen-effects'),
  recorder: document.getElementById('screen-recorder'),
  vocal: document.getElementById('screen-vocal'),
};

function show(name) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  screens[name].classList.add('active');
  window.scrollTo(0, 0);
}

document.querySelectorAll('.tool-card').forEach(card => {
  card.addEventListener('click', () => {
    if (card.disabled) return;
    const tool = card.dataset.tool;
    if (tool === 'effects') show('effects');
    if (tool === 'recorder') show('recorder');
    if (tool === 'vocal') show('vocal');
  });
});

document.getElementById('btn-back').addEventListener('click', () => show('home'));
document.getElementById('btn-back-recorder').addEventListener('click', () => show('home'));
document.getElementById('btn-back-vocal').addEventListener('click', () => show('home'));

const engine = new AudioEngine();
setupEffectsScreen(engine);
setupRecorderScreen();
setupVocalScreen();