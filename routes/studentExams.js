// routes/studentExams.js
const express = require("express");
const router = express.Router();

const StudentExam = require("../models/StudentExam");
const Exam = require("../models/Exam");
const Question = require("../models/Question");
const { calculateExamScore } = require("../utils/examScoring");

/** Yardımcı: I. parçadaki (test) doğru/yanlış/boşu yeniden sayar */
async function recountPartI(studentExam) {
  const qIds = studentExam.answers.map((a) => a.question);
  const qDocs = await Question.find({ _id: { $in: qIds } }).lean();
  const byId = {};
  qDocs.forEach((q) => (byId[String(q._id)] = q));

  let correct = 0,
    wrong = 0,
    blank = 0;
  for (const ans of studentExam.answers) {
    if (ans.part !== "I" || ans.type !== "test") continue;
    const q = byId[String(ans.question)];
    if (!ans.choice) blank++;
    else if (q && q.correctKey && ans.choice === q.correctKey) correct++;
    else wrong++;
  }
  return { correct, wrong, blank };
}

/**
 * PATCH /api/student-exams/:id/grade-open
 * body: { partIICorrect?: number, partIIICorrect?: number }
 * Not: Açık uçluda yanlış/boş = 0; burada sadece "doğru sayısı" girilir.
 */
router.patch("/:id/grade-open", async (req, res) => {
  try {
    const { id } = req.params;
    const rawII = req.body?.partIICorrect;
    const rawIII = req.body?.partIIICorrect;

    const se = await StudentExam.findById(id);
    if (!se) return res.status(404).json({ ok: false, message: "StudentExam not found" });

    const exam = await Exam.findById(se.exam).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });

    // Mevcut özet tablosunu kur
    const current = {
      I:   { correct: 0, wrong: 0, blank: 0, score: 0 },
      II:  { correct: 0, wrong: 0, blank: 0, score: 0 },
      III: { correct: 0, wrong: 0, blank: 0, score: 0 },
    };
    (se.summary?.parts || []).forEach((p) => {
      current[p.type] = {
        correct: p.correct || 0,
        wrong:   p.wrong   || 0,
        blank:   p.blank   || 0,
        score:   p.score   || 0,
      };
    });

    // I. parçayı güvence için yeniden say
    const p1 = await recountPartI(se);
    current.I.correct = p1.correct;
    current.I.wrong   = p1.wrong;
    current.I.blank   = p1.blank;

    // II ve III için öğretmen girdisi (yalnızca sayı verilmişse güncelle)
    if (rawII !== undefined && rawII !== null && !Number.isNaN(Number(rawII))) {
      const v = Math.max(0, parseInt(rawII, 10) || 0);
      current.II.correct = v;
      current.II.wrong = 0;
      current.II.blank = 0;
    }
    if (rawIII !== undefined && rawIII !== null && !Number.isNaN(Number(rawIII))) {
      const v = Math.max(0, parseInt(rawIII, 10) || 0);
      current.III.correct = v;
      current.III.wrong = 0;
      current.III.blank = 0;
    }

    // Puanları yeniden hesapla
    const partsForCalc = [
      { type: "I",   correct: current.I.correct,   wrong: current.I.wrong },
      { type: "II",  correct: current.II.correct,  wrong: current.II.wrong },
      { type: "III", correct: current.III.correct, wrong: current.III.wrong },
    ];
    const total = calculateExamScore({ grade: exam.grade, parts: partsForCalc });

    const partScores = partsForCalc.map((p) => ({
      type: p.type,
      correct: current[p.type].correct,
      wrong: current[p.type].wrong,
      blank: current[p.type].blank,
      score: calculateExamScore({
        grade: exam.grade,
        parts: [{ type: p.type, correct: p.correct, wrong: p.wrong }],
      }),
    }));

    se.summary = { grade: exam.grade, parts: partScores, totalScore: total };
    await se.save();

    return res.json({ ok: true, studentExam: se });
  } catch (e) {
    console.error(e);
    return res
      .status(500)
      .json({ ok: false, message: "Grade open error", error: e.message });
  }
});

module.exports = router;
