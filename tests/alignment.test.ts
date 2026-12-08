import {describe, expect, it} from 'vitest';
import {addElements, alignElements, createSnapshot, shapeBounds} from '../src/core/board.js';
import type {AlignmentMode, ShapeRecord} from '../src/core/types.js';

describe('alignment of visual material bounds', () => {
  it.each(['left', 'right', 'center-x', 'top', 'bottom', 'center-y'] as AlignmentMode[])(
    'aligns rotated and scaled media by their visible %s edge or center without changing the other axis', mode => {
      const snapshot = createSnapshot();
      const created = addElements(snapshot, 'page:moki', [
        {kind: 'image', x: -60, y: 40, width: 160, height: 70, source: 'data:image/png;base64,aA=='},
        {kind: 'image', x: 240, y: 180, width: 80, height: 130, source: 'data:image/png;base64,aA=='},
      ]);
      created.forEach((s, i) => {
        const shape = snapshot.document.store[s.id] as ShapeRecord;
        shape.rotation = i ? -30 : 90;
        shape.props.scaleX = i ? 0.7 : 1.5;
        shape.props.scaleY = i ? 1.2 : 0.8;
      });
      const before = created.map(s => ({shape: {...snapshot.document.store[s.id]} as ShapeRecord, box: shapeBounds(snapshot.document.store[s.id] as ShapeRecord)}));
      const horizontal = mode === 'left' || mode === 'center-x' || mode === 'right';
      const start = Math.min(...before.map(s => horizontal ? s.box.x : s.box.y));
      const end = Math.max(...before.map(s => horizontal ? s.box.x + s.box.width : s.box.y + s.box.height));
      alignElements(snapshot, created.map(s => s.id), mode);
      const after = created.map(s => snapshot.document.store[s.id] as ShapeRecord);
      after.forEach((shape, i) => {
        const box = shapeBounds(shape);
        const aligned = mode === 'left' ? box.x : mode === 'right' ? box.x + box.width : mode === 'center-x' ? box.x + box.width / 2
          : mode === 'top' ? box.y : mode === 'bottom' ? box.y + box.height : box.y + box.height / 2;
        expect(aligned).toBeCloseTo(mode === 'left' || mode === 'top' ? start : mode === 'right' || mode === 'bottom' ? end : (start + end) / 2, 7);
        expect(horizontal ? shape.y : shape.x).toBe(horizontal ? before[i]!.shape.y : before[i]!.shape.x);
        expect(shape.rotation).toBe(before[i]!.shape.rotation);
        expect(box.width).toBeCloseTo(before[i]!.box.width, 7);
        expect(box.height).toBeCloseTo(before[i]!.box.height, 7);
      });
    },
  );

  it.each(['distribute-horizontal', 'distribute-vertical'] as AlignmentMode[])('distributes rotated media with equal visual gaps using %s', mode => {
    const snapshot = createSnapshot();
    const items = addElements(snapshot, 'page:moki', [
      {kind: 'rectangle', x: 20, y: 10, width: 140, height: 30},
      {kind: 'rectangle', x: 300, y: 260, width: 80, height: 150},
      {kind: 'rectangle', x: 680, y: 600, width: 120, height: 50},
    ]);
    items.forEach((item, i) => { (snapshot.document.store[item.id] as ShapeRecord).rotation = [90, 30, -45][i]!; });
    const horizontal = mode === 'distribute-horizontal';
    const boxes = () => items.map(s => shapeBounds(snapshot.document.store[s.id] as ShapeRecord)).sort((a,b) => horizontal ? a.x-b.x : a.y-b.y);
    const before = boxes();
    // Repeated IDs are one selection, not extra slots in the distribution.
    alignElements(snapshot, [...items.map(s => s.id), items[1]!.id], mode);
    const after = boxes();
    const start = (b: typeof after[number]) => horizontal ? b.x : b.y;
    const end = (b: typeof after[number]) => start(b) + (horizontal ? b.width : b.height);
    expect(start(after[0]!)).toBeCloseTo(start(before[0]!), 7);
    expect(end(after[2]!)).toBeCloseTo(end(before[2]!), 7);
    expect(start(after[1]!) - end(after[0]!)).toBeCloseTo(start(after[2]!) - end(after[1]!), 7);
  });
});
