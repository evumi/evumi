import * as m from '@evumi/i18n/messages';
import trackerPackage from '../../../../../packages/tracker/package.json';

export const sdkFilename=`evumi-tracker-${trackerPackage.version}.tgz`;
export type Framework='html'|'javascript'|'react'|'nextjs'|'tanstack'|'vue'|'electron'|'react-native'|'rest'|'plausible';
export type GuideStep={title:string;description?:string;filename?:string;code:string};
const dataAttributeFeatures=new Set(['web-vitals','js-errors']);
function hostedScriptTag({domain,origin,features,includeApi=false}:{domain:string;origin:string;features:string[];includeApi?:boolean}){
 const scriptFlags=features.filter(feature=>!dataAttributeFeatures.has(feature)).sort();
 const attrs=[
  `data-domain="${domain}"`,
  ...(includeApi?[`data-api="${origin}/api/event"`]:[]),
  ...(features.includes('web-vitals')?['data-web-vitals']:[]),
  ...(features.includes('js-errors')?['data-js-errors']:[]),
  `src="${origin}/js/script${scriptFlags.length?'.'+scriptFlags.join('.'):''}.js"`,
 ];
 return `<script defer ${attrs[0]}\n  ${attrs.slice(1).join('\n  ')}></script>`;
}
export function trackingGuide(framework:Framework,{domain,origin,features,packageManager='npm',nextRouter='app',visitorIdentity='cookieless'}:{domain:string;origin:string;features:string[];packageManager?:string;nextRouter?:'app'|'pages';visitorIdentity?:'cookieless'|'browser'}):GuideStep[]{
 const quoted=JSON.stringify;
 const hasWebVitals=features.includes('web-vitals');
 const hasJsErrors=features.includes('js-errors');
 const script=hostedScriptTag({domain,origin,features});
 if(framework==='html')return [
  {title:m.guide_html_script_title(),description:m.guide_html_script_desc(),filename:'index.html',code:script},
  {title:m.guide_html_events_title(),description:m.guide_html_events_desc(),filename:'index.html',code:`<script>\n  window.plausible = window.plausible || function() {\n    (window.plausible.q = window.plausible.q || []).push(arguments);\n  };\n</script>\n\n<!-- Call after successful signup -->\n<script>\n  function onSignupSuccess() {\n    plausible('Signup', { props: { plan: 'pro' } });\n  }\n</script>`},
 ];
 if(framework==='plausible')return [{title:m.guide_plausible_title(),description:m.guide_plausible_desc(),filename:'index.html',code:hostedScriptTag({domain,origin,features,includeApi:true})}];
 if(framework==='rest')return [{title:m.guide_rest_title(),description:m.guide_rest_desc(),filename:m.guide_terminal(),code:`curl --request POST '${origin}/api/event' \\\n  --header 'User-Agent: REPLACE_WITH_REAL_VISITOR_USER_AGENT' \\\n  --header 'Content-Type: application/json' \\\n  --data '${JSON.stringify({n:'Signup',u:`https://${domain}/signup`,d:domain,p:{plan:'pro'}})}'`}];
 const command=packageManager==='npm'?'npm install':`${packageManager} add`;
 const extraTrackerOptions=`${hasWebVitals?'  webVitals: true,\n':''}${hasJsErrors?'  errors: { auto: true },\n':''}`;
 const steps:GuideStep[]=[
  {title:m.guide_install_sdk_title(),description:m.guide_install_sdk_desc(),filename:m.guide_terminal(),code:`${command} @evumi/tracker`},
  {title:m.guide_create_tracker_title(),description:m.guide_create_tracker_desc(),filename:'src/analytics.ts',code:`import { createTracker } from '@evumi/tracker';\n\nexport const analytics = createTracker({\n  domain: ${quoted(domain)},\n  apiHost: ${quoted(origin)},\n${visitorIdentity==='browser'?'  identity: "browser",\n':''}  routePatterns: ['/products/:id', '/users/:id'],\n  outboundLinks: ${features.includes('outbound-links')},\n  fileDownloads: ${features.includes('file-downloads')},\n${extraTrackerOptions}});`},
 ];
 if(framework==='electron') {
  steps[1]={title:m.guide_electron_tracker_title(),description:m.guide_electron_tracker_desc(),filename:'src/analytics.ts',code:`import { createElectronTracker } from '@evumi/tracker/electron';\n\nexport const analytics = createElectronTracker({\n  domain: ${quoted(domain)},\n  apiHost: ${quoted(origin)},\n${visitorIdentity==='browser'?'  identity: "browser",\n':''}  routePatterns: ['/projects/:id', '/users/:id'],\n${extraTrackerOptions}});`};
  steps.push({title:m.guide_electron_hash_title(),description:m.guide_electron_hash_desc(),filename:'src/renderer.ts',code:`import { installElectronHashRouter } from '@evumi/tracker/electron';\nimport { analytics } from './analytics';\n\nconst stop = installElectronHashRouter(analytics);\nwindow.addEventListener('beforeunload', stop, { once: true });`});
  steps.push({title:m.guide_electron_security_title(),description:m.guide_electron_security_desc(),filename:'main.ts / CSP',code:`// Keep these settings when creating the window:\nwebPreferences: {\n  contextIsolation: true,\n  nodeIntegration: false,\n  sandbox: true,\n}\n\n// Add this origin to your existing CSP connect-src:\n// ${origin}\n// For example: connect-src 'self' ${origin};`});
 }
 if(framework==='react-native') {
  // An Expo project installs AsyncStorage through expo so the native version matches the SDK.
  steps[0]={title:m.guide_install_sdk_title(),description:m.mobile_sdk_guide_install_desc(),filename:m.guide_terminal(),code:`${command} @evumi/tracker\nnpx expo install @react-native-async-storage/async-storage\n# Bare React Native: ${command} @react-native-async-storage/async-storage`};
  steps[1]={title:m.mobile_sdk_guide_tracker_title(),description:m.mobile_sdk_guide_tracker_desc(),filename:'src/analytics.ts',code:`import AsyncStorage from '@react-native-async-storage/async-storage';\nimport { createMobileTracker } from '@evumi/tracker/react-native';\n\nexport const analytics = createMobileTracker({\n  domain: ${quoted(domain)},\n  apiHost: ${quoted(origin)},\n  appVersion: '1.0.0',\n  storage: AsyncStorage,\n${visitorIdentity==='browser'?'  identity: "install",\n':''}});`};
  steps.push(
   {title:m.mobile_sdk_guide_expo_title(),description:m.mobile_sdk_guide_expo_desc(),filename:'app/_layout.tsx',code:`import { Slot, usePathname, useSegments } from 'expo-router';\nimport { useExpoRouterScreens } from '@evumi/tracker/react-native';\nimport { analytics } from '../src/analytics';\n\nexport default function RootLayout() {\n  useExpoRouterScreens(analytics, usePathname(), useSegments());\n  return <Slot />;\n}`},
   {title:m.mobile_sdk_guide_navigation_title(),description:m.mobile_sdk_guide_navigation_desc(),filename:'App.tsx',code:`import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';\nimport { trackReactNavigation } from '@evumi/tracker/react-native';\nimport { analytics } from './analytics';\n\nexport default function App() {\n  const navigation = useNavigationContainerRef();\n  const screens = trackReactNavigation(analytics, navigation);\n  return (\n    <NavigationContainer ref={navigation} onReady={screens.onReady} onStateChange={screens.onStateChange}>\n      {/* navigators */}\n    </NavigationContainer>\n  );\n}`},
   {title:m.mobile_sdk_guide_consent_title(),description:m.mobile_sdk_guide_consent_desc(),filename:'src/consent.ts',code:`import { analytics } from './analytics';\n\n// Create the tracker with enabled: false, then:\nexport async function onConsentChanged(granted: boolean) {\n  await analytics.setEnabled(granted);\n}`},
  );
 }
 if(framework==='javascript')steps.push({title:m.guide_js_track_title(),description:m.guide_js_track_desc(),filename:'src/main.ts',code:`import { analytics } from './analytics';\n\nvoid analytics.pageview();\n\n// Call after a successful route navigation:\nexport function onProductRoute(pathname: string, navigationKey: string) {\n  void analytics.pageview({ url: pathname, routeTemplate: '/products/:id', navigationId: navigationKey });\n}\n\n// Call after the action succeeds:\nexport function onSignupSuccess() {\n  void analytics.track('Signup', { props: { plan: 'pro' } });\n}`});
 if(framework==='react')steps.push({title:m.guide_react_mount_title(),description:m.guide_react_mount_desc(),filename:'src/Analytics.tsx',code:`import { EvumiProvider, EvumiPageview } from '@evumi/tracker/react';\nimport { analytics } from './analytics';\n\nexport function Analytics({ pathname, navigationKey }: {\n  pathname: string; navigationKey?: string;\n}) {\n  return (\n    <EvumiProvider tracker={analytics}>\n      <EvumiPageview url={pathname} navigationId={navigationKey} />\n    </EvumiProvider>\n  );\n}`});
 if(framework==='nextjs'&&nextRouter==='app')steps.push(
  {title:m.guide_next_app_client_title(),description:m.guide_next_app_client_desc(),filename:'app/analytics.tsx',code:`'use client';\n\nimport { EvumiNext } from '@evumi/tracker/nextjs';\nimport { analytics } from '../src/analytics';\n\nexport default function Analytics() {\n  return <EvumiNext tracker={analytics} />;\n}`},
  {title:m.guide_next_app_layout_title(),filename:'app/layout.tsx',code:`import type { ReactNode } from 'react';\nimport Analytics from './analytics';\n\nexport default function RootLayout({ children }: { children: ReactNode }) {\n  return <html lang="zh-CN"><body>\n    {children}\n    <Analytics />\n  </body></html>;\n}`},
 );
 if(framework==='nextjs'&&nextRouter==='pages')steps.push({title:m.guide_next_pages_title(),description:m.guide_next_pages_desc(),filename:'pages/_app.tsx',code:`import type { AppProps } from 'next/app';\nimport { EvumiNextPages } from '@evumi/tracker/nextjs/pages';\nimport { analytics } from '../src/analytics';\n\nexport default function App({ Component, pageProps }: AppProps) {\n  return <>\n    <EvumiNextPages tracker={analytics} />\n    <Component {...pageProps} />\n  </>;\n}`});
 if(framework==='tanstack')steps.push({title:m.guide_tanstack_title(),description:m.guide_tanstack_desc(),filename:'src/routes/__root.tsx',code:`import { createRootRoute, Outlet } from '@tanstack/react-router';\nimport { EvumiTanStack } from '@evumi/tracker/tanstack';\nimport { analytics } from '../analytics';\n\nexport const Route = createRootRoute({ component: Root });\n\nfunction Root() {\n  return <>\n    <EvumiTanStack tracker={analytics} />\n    <Outlet />\n  </>;\n}`});
 if(framework==='vue')steps.push({title:m.guide_vue_title(),description:m.guide_vue_desc(),filename:'src/main.ts',code:`import { createApp } from 'vue';\nimport { createEvumiPlugin } from '@evumi/tracker/vue';\nimport App from './App.vue';\nimport { router } from './router';\nimport { analytics } from './analytics';\n\nconst app = createApp(App);\napp.use(router);\napp.use(createEvumiPlugin({ tracker: analytics, router }));\napp.mount('#app');`});
 if(hasJsErrors&&framework!=='react-native')steps.push({title:m.errors_guide_title(),description:m.errors_guide_desc(),filename:m.guide_event_handler(),code:`import { analytics } from './analytics';\n\n// Optional: report caught errors manually\nexport function onActionError(error: unknown) {\n  void analytics.captureException(error);\n}`});
 if(framework!=='javascript')steps.push({title:m.guide_conversions_title(),description:m.guide_conversions_desc(),filename:m.guide_event_handler(),code:`import { analytics } from './analytics';\n\nexport function onSignupSuccess() {\n  void analytics.track('Signup', { props: { plan: 'pro' } });\n}`});
 return steps;
}
