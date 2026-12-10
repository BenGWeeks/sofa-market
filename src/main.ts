import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { app } from './lib/app.svelte';

// What was looked at is read first (a moment, from IndexedDB), so Home's first visit has it.
void app.remember().finally(() => {
  app.start();
  mount(App, { target: document.getElementById('app')! });
});
