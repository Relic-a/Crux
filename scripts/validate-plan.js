#!/usr/bin/env node

/**
 * CLI script: validates a plan JSON file against plan.schema.json.
 *
 * Usage:
 *   node scripts/validate-plan.js <path-to-plan.json>
 *
 * Exit 0 on success, 1 on validation failure (prints specific errors).
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const schemaPath = path.join(__dirname, '..', 'src', 'schemas', 'plan.schema.json');
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

const ajv = new Ajv({ allErrors: true });
const validateSchema = ajv.compile(schema);

/**
 * Validates difficulty progression rules from §3.4 of the spec:
 * 1. Chapter difficulty is non-decreasing across the array, starting ≤2, ending ≥3
 * 2. Within each chapter, subchapter difficulty is within ±1 of chapter difficulty
 * 3. First subchapter difficulty ≤ chapter difficulty
 * 4. At least one subchapter reaches chapter difficulty
 */
function validateProgression(plan) {
  const errors = [];
  const chapters = plan.chapters;

  // Rule 1a: chapter difficulty non-decreasing
  for (let i = 1; i < chapters.length; i++) {
    if (chapters[i].difficulty < chapters[i - 1].difficulty) {
      errors.push(
        `Progression violation: Chapter "${chapters[i].id}" difficulty (${chapters[i].difficulty}) ` +
        `is lower than previous chapter "${chapters[i - 1].id}" difficulty (${chapters[i - 1].difficulty}). ` +
        `Chapter difficulties must be non-decreasing.`
      );
    }
  }

  // Rule 1b: starting ≤ 2
  if (chapters.length > 0 && chapters[0].difficulty > 2) {
    errors.push(
      `Progression violation: First chapter "${chapters[0].id}" difficulty (${chapters[0].difficulty}) ` +
      `must be ≤ 2.`
    );
  }

  // Rule 1c: ending ≥ 3
  if (chapters.length > 0 && chapters[chapters.length - 1].difficulty < 3) {
    errors.push(
      `Progression violation: Last chapter "${chapters[chapters.length - 1].id}" difficulty ` +
      `(${chapters[chapters.length - 1].difficulty}) must be ≥ 3.`
    );
  }

  // Rules 2-4: per-chapter subchapter checks
  for (const chapter of chapters) {
    const chapDiff = chapter.difficulty;
    const subs = chapter.subchapters;

    if (subs.length === 0) continue;

    // Rule 2: subchapter difficulty within ±1 of chapter difficulty
    for (const sub of subs) {
      if (Math.abs(sub.difficulty - chapDiff) > 1) {
        errors.push(
          `Progression violation: Subchapter "${sub.id}" difficulty (${sub.difficulty}) ` +
          `is more than ±1 from chapter "${chapter.id}" difficulty (${chapDiff}).`
        );
      }
    }

    // Rule 3: first subchapter difficulty ≤ chapter difficulty
    if (subs[0].difficulty > chapDiff) {
      errors.push(
        `Progression violation: First subchapter "${subs[0].id}" difficulty (${subs[0].difficulty}) ` +
        `exceeds chapter "${chapter.id}" difficulty (${chapDiff}). First subchapter must orient at or below chapter level.`
      );
    }

    // Rule 4: at least one subchapter reaches chapter difficulty
    const hasReaching = subs.some(s => s.difficulty === chapDiff);
    if (!hasReaching) {
      errors.push(
        `Progression violation: No subchapter in chapter "${chapter.id}" reaches the chapter difficulty ` +
        `(${chapDiff}). At least one subchapter must match the chapter difficulty.`
      );
    }
  }

  return errors;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node scripts/validate-plan.js <path-to-plan.json>');
    process.exit(1);
  }

  const planPath = path.resolve(args[0]);

  if (!fs.existsSync(planPath)) {
    console.error(`File not found: ${planPath}`);
    process.exit(1);
  }

  let plan;
  try {
    const raw = fs.readFileSync(planPath, 'utf8');
    plan = JSON.parse(raw);
  } catch (err) {
    console.error(`Invalid JSON: ${err.message}`);
    process.exit(1);
  }

  // Schema validation
  const valid = validateSchema(plan);
  if (!valid) {
    console.error('Schema validation FAILED:');
    for (const err of validateSchema.errors) {
      console.error(`  - ${err.instancePath || '(root)'}: ${err.message}`);
    }
    process.exit(1);
  }

  // Progression validation
  const progErrors = validateProgression(plan);
  if (progErrors.length > 0) {
    console.error('Progression validation FAILED:');
    for (const err of progErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(`OK: ${planPath} is a valid Crux plan.`);
  process.exit(0);
}

main();
