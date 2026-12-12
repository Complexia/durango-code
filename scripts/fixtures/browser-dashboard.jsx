// Local production React build for browser benchmarks. Changing the generation
// replaces every row, while the window mode reuses nodes for different tickets.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

function Dashboard() {
  const [windowed, setWindowed] = useState(false);
  const [start, setStart] = useState(0);
  const [generation, setGeneration] = useState(0);
  const [selection, setSelection] = useState('None');
  const [phase, setPhase] = useState('Standby');
  const [result, setResult] = useState('Idle');
  const [project, setProject] = useState('');
  const [saved, setSaved] = useState('');
  const fetchNext = async () => {
    setResult('Loading');
    const response = await fetch('/delayed');
    setResult(await response.text());
  };
  const select = (id) => {
    setGeneration(generation + 1);
    setSelection('Inspected ' + id + ' run ' + (generation + 1));
  };
  return <main>
    <h1>Dashboard</h1>
    <button onClick={() => {
      setPhase('Pending');
      setTimeout(() => setPhase(phase === 'Even' ? 'Odd' : 'Even'), 180);
    }}>Refresh</button>
    <p>{phase}</p>
    <button onClick={fetchNext}>Fetch result</button>
    <p>{result}</p>
    <label>Project <input value={project} onChange={e => setProject(e.target.value)} /></label>
    <button onClick={() => setSaved(project)}>Save draft</button>
    <p>Saved {saved}</p>
    <button onClick={() => {setWindowed(!windowed); setStart(0);}}>
      {windowed ? 'Show all' : 'Virtualize'}
    </button>
    <p>{selection}</p>
    <div style={windowed ? {height: 280, overflow: 'auto'} : {}}
      onScroll={e => setStart(Math.min(280, Math.floor(e.currentTarget.scrollTop / 28)))}>
      <div style={windowed ? {height: 8400} : {}}>
        <table style={{borderCollapse: 'collapse', transform: 'translateY(' + start * 28 + 'px)'}}>
          <tbody>{Array.from({length: windowed ? 20 : 300}, (_, i) => {
            const id = 1001 + start + i;
            return <tr key={windowed ? i : generation + '-' + i} style={{height: 28}}>
              <td>Ticket {id}</td><td>Team {id % 12}</td><td>Queued</td>
              <td><button onClick={() => select(id)}>Inspect</button></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Dashboard />);
