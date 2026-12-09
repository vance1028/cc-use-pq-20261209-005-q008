import { requireEvidence } from '../errors.js';

export function gcd(left, right) {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

export function rational(num, den) {
  requireEvidence(den > 0n, 'RATIONAL', 'Rational denominator must be positive');
  if (num === 0n) return { num: 0n, den: 1n };
  const divisor = gcd(num, den);
  return { num: num / divisor, den: den / divisor };
}

export function addRational(left, right) {
  return rational(left.num * right.den + right.num * left.den, left.den * right.den);
}

export function subtractRational(left, right) {
  return rational(left.num * right.den - right.num * left.den, left.den * right.den);
}

export function compareRational(left, right) {
  const difference = left.num * right.den - right.num * left.den;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}
