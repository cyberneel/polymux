import { test } from 'node:test';
import assert from 'node:assert/strict';
import { termLook, TERM_THEME } from '../src/client/look.js';

const light = { bg: '#fdf6e3', surface: '#eee8d5', text: '#073642', muted: '#586e75', border: '#d6cfb8', accent: '#b03a7a' };
const dark = { bg: '#101826', surface: '#1a2436', text: '#e8eef8', muted: '#93a1b8', border: '#2a3650', accent: '#7fb4ff' };

test('no look, or one with anything but #rrggbb in it, keeps the terminal as it was', () => {
  const plain = { theme: TERM_THEME, minimumContrastRatio: 1 };
  const bad = ['red', '#fff', '#12345g', '#101826;}', '#101826\n', 'url(//x.test/a)', 'var(--fg)', '', null, undefined, 1052710, ['#101826'], {}];
  for (const p of [undefined, null, 'dark', {}, ...bad.map((v) => ({ ...dark, bg: v })), ...bad.map((v) => ({ ...dark, accent: v }))])
    assert.deepEqual(termLook(p), plain);
});

test('a palette becomes the terminal theme, dark or light', () => {
  for (const p of [dark, light]) {
    const { theme, minimumContrastRatio } = termLook(p);
    assert.deepEqual([theme.background, theme.foreground, theme.cursor, theme.cursorAccent], [p.bg, p.text, p.text, p.bg]);
    assert.ok(minimumContrastRatio >= 4.5); // what keeps every ANSI colour readable on it
    for (const v of Object.values(theme)) assert.match(v, /^#[0-9a-f]{6}$/i);
  }
  assert.equal(termLook(light).theme.selectionBackground, '#ccd0c3'); // the ground, a fifth of the way to the text
  assert.equal(termLook({ ...dark, bg: '#000000', text: '#ffffff' }).theme.selectionBackground, TERM_THEME.selectionBackground);
});

test('high contrast (muted text at 7:1 or more) asks the same of the terminal', () => {
  assert.equal(termLook({ ...light, muted: '#767676' }).minimumContrastRatio, 4.5);
  assert.equal(termLook({ ...light, muted: '#333333' }).minimumContrastRatio, 7);
});
