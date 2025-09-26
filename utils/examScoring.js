// utils/examScoring.js
// 9. sınıf puanlama
function scorePart9(partType, correct, wrong) {
  if (partType === "I") {
    let result = correct + wrong * -0.25;
    if (result < 0) result = 0;
    return result * (100 / 29);
  }
  if (partType === "II") {
    return correct * (100 / 29);
  }
  if (partType === "III") {
    return correct * (200 / 29);
  }
  return 0;
}

// 11. sınıf puanlama
function scorePart11(partType, correct, wrong) {
  if (partType === "I") {
    let result = correct + wrong * -0.25;
    if (result < 0) result = 0;
    return result * (25 / 8);
  }
  if (partType === "II") {
    return correct * (25 / 8);
  }
  if (partType === "III") {
    return correct * (25 / 4);
  }
  return 0;
}

// Genel hesap
function calculateExamScore({ grade, parts }) {
  let total = 0;

  for (const part of parts) {
    const { type, correct, wrong } = part;

    if (grade === "9") {
      total += scorePart9(type, correct, wrong);
    } else if (grade === "11") {
      total += scorePart11(type, correct, wrong);
    }
  }

  return Math.round(total);
}

module.exports = { calculateExamScore };
