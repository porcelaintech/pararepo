import type { PhaseMarker } from '../overview'

const phases = ['规划', '修改', '验证', '接收']

export function PhaseHeader() {
  return <div className="board-rail-head" aria-hidden="true">
    <span>需求</span>{phases.map(phase => <span key={phase}>{phase}</span>)}
  </div>
}

export function PhaseTrack({markers}: {markers: PhaseMarker[]}) {
  const visible = new Map(markers.map(marker => [marker.position, marker]))
  return <span className="board-track" aria-hidden="true">
    {phases.map(phase => <span className="board-station" key={phase}><i/></span>)}
    {[...visible.values()].map(({position,tone}) => position === null ? null : <span key={position}
      className={'board-marker is-' + tone} style={{left: (position / (phases.length - 1) * 100) + '%'}}/>)}
  </span>
}
