import React, { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createTracker } from '../dist/index.js';
import { EvumiProvider, EvumiPageview, useEvumi } from '../dist/react.js';
const tracker = createTracker({ domain: 'demo.evumi.test', apiHost: 'http://localhost:18087', captureOnLocalhost: true, routePatterns: ['/sdk-react/users/:id'] });
function App() {
  const [id, setId] = useState(1);
  const analytics = useEvumi();
  return <><EvumiPageview url={`/sdk-react/users/${id}`} /><h1>React SDK fixture</h1><p>User {id}</p><button onClick={()=>setId(id+1)}>Next user</button><button onClick={()=>{void analytics.track('SDK React click');void analytics.track('SDK React click');}}>Two events</button></>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><EvumiProvider tracker={tracker}><App /></EvumiProvider></StrictMode>);
