import { getCallSites } from 'node:util';
export function capture() {
  return { frame: getCallSites(1)[0], stack: new Error('inline').stack.split('\n')[1] };
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJvcmlnaW5hbCJdLCJzb3VyY2VzIjpbIm9yaWdpbmFsLWVzbS50cyJdLCJtYXBwaW5ncyI6IkFBSUE7QUFDQUE7QUFDQUE7QUFDQTtBQUNBOyJ9
