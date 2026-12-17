// The foreign module of src/Circles.purs. "p5" resolves through `%install-js p5 <url>`.
import p5 from "p5";

export const rings = parent => n => () => {
  new p5(s => {
    s.setup = () => { s.createCanvas(200, 200); s.background(245); s.noLoop(); s.noFill(); };
    s.draw = () => {
      for (let i = n; i > 0; i--) { s.stroke(40, 90 + i * 25, 200); s.strokeWeight(4); s.circle(100, 100, i * 36); }
    };
  }, parent);
};
