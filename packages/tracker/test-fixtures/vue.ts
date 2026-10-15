import { createApp, h } from 'vue';
import { createRouter, createWebHistory, RouterView, RouterLink } from 'vue-router';
import { createTracker } from '../dist/index.js';
import { createEvumiPlugin } from '../dist/vue.js';
const tracker = createTracker({ domain:'demo.evumi.test',apiHost:'http://localhost:18087',captureOnLocalhost:true });
const router = createRouter({ history:createWebHistory(), routes:[{path:'/sdk-vue/users/:id',component:{render:()=>h('div',[h('h1','Vue SDK fixture'),h(RouterLink,{to:'/sdk-vue/users/2'},()=> 'Next user')])}}] });
createApp({render:()=>h(RouterView)}).use(router).use(createEvumiPlugin({tracker,router})).mount('#root');
