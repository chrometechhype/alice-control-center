import { createApp } from 'vue';
import App from './App.vue';
import { router } from './router';
import './styles/main.css';
import './styles/extra.css';
import './styles/expressive.css';
import './styles/console.css';
import './styles/winter.css';

createApp(App).use(router).mount('#app');
