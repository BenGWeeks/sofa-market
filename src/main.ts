import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { app } from './lib/app.svelte';

app.start();
mount(App, { target: document.getElementById('app')! });
// What was looked at comes from IndexedDB, alongside: nothing public waits for it (see AppState.remember).
void app.remember();
