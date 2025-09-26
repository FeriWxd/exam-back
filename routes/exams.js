// routes/exams.js
const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");

const Exam = require("../models/Exam");
const Question = require("../models/Question");
const StudentExam = require("../models/StudentExam");
const { calculateExamScore } = require("../utils/examScoring");

/* ===================== Helpers ===================== */
function seededRandom(seed) {
  let x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}
function pickRandom(arr, n, seedBase = 1) {
  const copy = [...arr];
  const picked = [];
  let seed = seedBase;
  while (copy.length && picked.length < n) {
    const idx = Math.floor(seededRandom(seed++) * copy.length);
    picked.push(copy.splice(idx, 1)[0]);
  }
  return picked;
}
function getUserId(req) {
  return req.user?._id || req.body?.userId || req.query?.userId || null;
}
function inferStatus(e) {
  const now = Date.now();
  const start = e?.startAt ? new Date(e.startAt).getTime() : 0;
  const end = start + (e?.durationMin || 0) * 60000;
  if (!start) return "draft";
  if (now < start) return "scheduled";
  if (now >= start && now <= end) return "active";
  return "completed";
}

/** Esnek subject & difficulty aliasları */
const SUBJECT_ALIASES = {
  numeric: ["math", "sayisal", "sayısal", "numeric"],
  geometry: ["geometry", "geometri"],
};
const DIFF_ALIASES = {
  easy: ["easy", "kolay"],
  mid: ["mid", "medium", "orta"],
  hard: ["hard", "zor"],
};

/** topicIds stringlerini ObjectId’ye de çevir; her ikisini de deneyeceğiz */
function expandTopicIdVariants(topicIds) {
  const out = { strings: [], objectIds: [] };
  (topicIds || []).forEach((t) => {
    if (!t) return;
    out.strings.push(String(t));
    try {
      out.objectIds.push(new mongoose.Types.ObjectId(String(t)));
    } catch {}
  });
  return out;
}

/** Test / Açık uçlu ayırımı için esnek clause (optionsEmbedded / options) */
function choiceClause(wantTest) {
  const testClause = {
    $or: [
      { optionsEmbedded: true },
      { options: { $exists: true, $not: { $size: 0 } } },
      { questionFormat: "test" },
      { type: "test" },
    ],
  };
  const openClause = {
    $or: [
      { optionsEmbedded: false },
      { optionsEmbedded: { $exists: false } },
      { options: { $exists: false } },
      { options: { $size: 0 } },
      { questionFormat: "open" },
      { type: "open" },
    ],
  };
  return wantTest ? testClause : openClause;
}

/** Konu alanları için geniş eşleme (string ve ObjectId varyantları) */
function topicClause(topicIds) {
  const { strings, objectIds } = expandTopicIdVariants(topicIds);
  const ors = [];

  // Tek alan (string/ObjectId) eşleşmeleri
  if (strings.length) ors.push({ topic: { $in: strings } });
  if (objectIds.length) ors.push({ topicId: { $in: objectIds } });

  // Array alanlar
  if (strings.length) {
    ors.push({ topics: { $elemMatch: { $in: strings } } });
    ors.push({ topicIds: { $elemMatch: { $in: strings } } });
    ors.push({ tags: { $elemMatch: { $in: strings } } });
  }
  if (objectIds.length) {
    ors.push({ topics: { $elemMatch: { $in: objectIds } } });
    ors.push({ topicIds: { $elemMatch: { $in: objectIds } } });
    ors.push({ tags: { $elemMatch: { $in: objectIds } } });
  }

  // Eğer hiçbir varyant yoksa, boş dönersek ana sorgu çökmesin diye false döneriz
  return ors.length ? { $or: ors } : { _alwaysFalse: "__no_topics__" };
}

/** Subject & diff için esnek eşleme */
function subjectDiffClause(domain, diff) {
  const subjectList = SUBJECT_ALIASES[domain] || [domain];
  const diffList = DIFF_ALIASES[diff] || [diff];

  return [
    { $or: [{ category: { $in: subjectList } }, { area: { $in: subjectList } }, { subject: { $in: subjectList } }] },
    { difficulty: { $in: diffList } },
  ];
}

/** Havuz sorgusu (konulu) */
function buildPoolQuery({ domain, diff, wantTest, topicIds }) {
  const clauses = subjectDiffClause(domain, diff);
  const topic = topicClause(topicIds);
  const choice = choiceClause(wantTest);
  return { $and: [...clauses, choice, topic] };
}

/** Havuz sorgusu (topicsiz fallback) */
function buildPoolQueryNoTopic({ domain, diff, wantTest }) {
  const clauses = subjectDiffClause(domain, diff);
  const choice = choiceClause(wantTest);
  return { $and: [...clauses, choice] };
}

/* ===================== LISTE: GET /api/exams ===================== */
router.get("/", async (req, res, next) => {
  try {
    const { q, grade, status, limit = 100, skip = 0 } = req.query;

    const filter = {};
    if (q) filter.title = { $regex: q, $options: "i" };
    if (grade) filter.grade = String(grade);
    if (status) filter.status = status;

    const items = await Exam.find(filter)
      .sort({ createdAt: -1 })
      .skip(parseInt(skip, 10) || 0)
      .limit(Math.min(parseInt(limit, 10) || 100, 500))
      .lean();

    const mapped = items.map((e) => ({
      _id: e._id,
      title: e.title,
      grade: e.grade,
      groups: e.groups || [],
      startAt: e.startAt,
      durationMin: e.durationMin,
      status: e.status || inferStatus(e),
      createdAt: e.createdAt,
    }));

    res.json({ items: mapped });
  } catch (err) {
    next(err);
  }
});

/* ========== ADMIN: Sınav oluştur (esnek havuz & debug) ========== */
router.post("/", async (req, res) => {
  try {
    const {
      title,
      grade,
      groups = [],
      topicIds = [],
      startAt,
      durationMin,
      parts = [],
    } = req.body;

    if (!grade)   return res.status(400).json({ ok:false, message:"grade gerekli" });
    if (!startAt) return res.status(400).json({ ok:false, message:"startAt gerekli" });
    if (!durationMin) return res.status(400).json({ ok:false, message:"durationMin gerekli" });
    if (!Array.isArray(topicIds) || topicIds.length === 0)
      return res.status(400).json({ ok:false, message:"En az bir konu (topicIds) seçilmeli" });

    const seed = Math.floor(Math.random() * 100000);
    const DIFFS = ["easy", "mid", "hard"];

    const builtParts = [];
    const partDebug = []; // << debug bilgisi

    for (const prt of parts) {
      const pickedIds = [];
      const fmt = prt.format === "open" ? "open" : "test";
      const wantTest = fmt === "test";

      const debugRows = [];

      for (const domain of ["numeric", "geometry"]) {
        for (const diff of DIFFS) {
          const need = Math.max(0, parseInt(prt?.counts?.[domain]?.[diff] || 0, 10) || 0);
          if (!need) continue;

          // 1) Konulu sorgu
          const qWithTopic = buildPoolQuery({ domain, diff, wantTest, topicIds });
          let pool = await Question.find(qWithTopic, { _id: 1 }).lean();

          // 2) Fallback: konusuz (eğer 0 ise)
          let usedNoTopic = false;
          if (!pool.length) {
            usedNoTopic = true;
            const qNoTopic = buildPoolQueryNoTopic({ domain, diff, wantTest });
            pool = await Question.find(qNoTopic, { _id: 1 }).lean();
          }

          const chosen = pool.length ? pickRandom(pool.map(p => p._id), need, seed + (prt.type?.charCodeAt?.(0) || 0)) : [];
          pickedIds.push(...chosen);

          debugRows.push({
            domain, diff, need,
            poolWithTopic: usedNoTopic ? 0 : pool.length, // havuzu finalde tuttuğumuz için bu alan daha anlaşılır olsun
            usedNoTopic,
            selected: chosen.length,
          });
        }
      }

      builtParts.push({
        type: prt.type || "I",
        format: fmt,
        questions: pickedIds,
        rules: {},
        weightCoeff: 1,
      });

      partDebug.push({
        type: prt.type || "I",
        format: fmt,
        rows: debugRows,
        totalSelected: pickedIds.length,
      });
    }

    const exam = await Exam.create({
      title: title || `${grade}. Sınıf Sınavı`,
      grade,
      groups,
      topicsSelected: [{ section: "-", subject: "-", topics: topicIds }],
      startAt,
      durationMin,
      parts: builtParts,
      seed,
      status: "published",
    });

    return res.json({ ok: true, exam, partDebug });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok:false, message:"Exam create error", error: err.message });
  }
});

/* ===================== ADMIN: Soru swap ===================== */
router.patch("/:id/swap/:questionId", async (req, res) => {
  try {
    const { id, questionId } = req.params;
    const { altTopicIds = [] } = req.body;

    const exam = await Exam.findById(id).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });

    let partIdx = -1, qIdx = -1;
    for (let i = 0; i < exam.parts.length; i++) {
      const idx = exam.parts[i].questions.findIndex((q) => String(q) === String(questionId));
      if (idx !== -1) { partIdx = i; qIdx = idx; break; }
    }
    if (partIdx === -1) return res.status(400).json({ ok: false, message: "Question not in exam" });

    const oldQ = await Question.findById(questionId).lean();
    if (!oldQ) return res.status(404).json({ ok: false, message: "Old question not found" });

    const cat = oldQ.category || oldQ.area || oldQ.subject;
    const qQuery = {
      $or: [{ category: cat }, { area: cat }, { subject: cat }],
      difficulty: oldQ.difficulty,
      _id: { $nin: exam.parts.flatMap((p) => p.questions) },
      $and: [],
    };

    // test/open uyumu
    if (oldQ.optionsEmbedded === true || (Array.isArray(oldQ.options) && oldQ.options.length)) {
      qQuery.$and.push({ $or: [{ optionsEmbedded: true }, { options: { $exists: true, $not: { $size: 0 } } }] });
    } else {
      qQuery.$and.push({
        $or: [
          { optionsEmbedded: false },
          { optionsEmbedded: { $exists: false } },
          { options: { $exists: false } },
          { options: { $size: 0 } },
        ],
      });
    }

    // konu daraltma
    if (altTopicIds.length) {
      const { strings, objectIds } = expandTopicIdVariants(altTopicIds);
      const ors = [];
      if (strings.length) {
        ors.push({ topic: { $in: strings } });
        ors.push({ topics: { $elemMatch: { $in: strings } } });
        ors.push({ topicIds: { $elemMatch: { $in: strings } } });
        ors.push({ tags: { $elemMatch: { $in: strings } } });
      }
      if (objectIds.length) {
        ors.push({ topicId: { $in: objectIds } });
        ors.push({ topics: { $elemMatch: { $in: objectIds } } });
        ors.push({ topicIds: { $elemMatch: { $in: objectIds } } });
        ors.push({ tags: { $elemMatch: { $in: objectIds } } });
      }
      if (ors.length) qQuery.$and.push({ $or: ors });
    }

    const pool = await Question.find(qQuery, { _id: 1 }).lean();
    if (!pool.length) return res.status(400).json({ ok: false, message: "No alternative question" });

    const [replacement] = pickRandom(pool.map((p) => p._id), 1, (exam.seed || 1) + Date.now());
    const $set = {};
    $set[`parts.${partIdx}.questions.${qIdx}`] = replacement;

    const updated = await Exam.findByIdAndUpdate(
      id,
      { $set, $inc: { version: 1 } },
      { new: true }
    );

    return res.json({ ok: true, exam: updated, replaced: { from: questionId, to: replacement } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Swap error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Aktif sınav ===================== */
router.get("/active", async (req, res) => {
  try {
    const group = req.query.group;
    const now = new Date();

    const candidates = await Exam.find({
      status: "published",
      startAt: { $lte: now },
      ...(group ? { groups: group } : {}),
    }).lean();

    const active = candidates.find(e => {
      const dur = Number(e?.durationMin) || 0;
      const end = new Date(new Date(e.startAt).getTime() + dur * 60000);
      return now < end;
    });
    if (!active) return res.json({ ok: true, exam: null });

    const userId = getUserId(req);
    if (userId) {
      const se = await StudentExam.findOne({ exam: active._id, user: userId, status: "submitted" }).lean();
      if (se) return res.json({ ok: true, exam: null, reason: "already_submitted" });
    }

    return res.json({ ok: true, exam: active });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Active exam error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Sınavı başlat ===================== */
router.post("/:id/start", async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const exam = await Exam.findById(id).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });

    const now = new Date();
    const examEnd = new Date(new Date(exam.startAt).getTime() + (Number(exam.durationMin) || 0) * 60000);
    if (now < new Date(exam.startAt)) return res.status(403).json({ ok: false, message: "Exam not started yet" });
    if (now >= examEnd) return res.status(403).json({ ok: false, message: "Exam time over" });

    const submitted = await StudentExam.findOne({ exam: id, user: userId, status: "submitted" }).lean();
    if (submitted) return res.status(403).json({ ok: false, message: "Already submitted" });

    let se = await StudentExam.findOne({ exam: id, user: userId });
    if (!se) {
      const questionOrder = (exam.parts || []).flatMap((p) => p.questions || []);
      se = await StudentExam.create({
        exam: id,
        user: userId,
        version: exam.version,
        status: "started",
        startedAt: now,
        questionOrder,
        answers: questionOrder.map((qId) => ({
          question: qId,
          part: (exam.parts.find((p) => p.questions.map(String).includes(String(qId))) || {}).type || "I",
          type: (exam.parts.find((p) => p.questions.map(String).includes(String(qId))) || {}).format || "test",
          choice: null,
          text: "",
        })),
        summary: { grade: exam.grade, parts: [] },
      });
    } else if (se.status === "not_started") {
      se.status = "started";
      se.startedAt = now;
      await se.save();
    }

    return res.json({ ok: true, studentExam: se, exam });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Start error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Cevap kaydet ===================== */
router.patch("/:id/answer", async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    const { questionId, choice = null, text = "" } = req.body;
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const se = await StudentExam.findOne({ exam: id, user: userId });
    if (!se) return res.status(404).json({ ok: false, message: "StudentExam not found" });
    if (se.status !== "started") return res.status(403).json({ ok: false, message: "Not editable" });

    const idx = se.answers.findIndex((a) => String(a.question) === String(questionId));
    if (idx === -1) return res.status(400).json({ ok: false, message: "Question not in exam" });

    if (choice !== null) se.answers[idx].choice = choice;
    if (text !== undefined) se.answers[idx].text = text;

    await se.save();
    return res.json({ ok: true, studentExam: se });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Answer save error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Sınavı bitir ===================== */
router.post("/:id/submit", async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const exam = await Exam.findById(id).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });

    const se = await StudentExam.findOne({ exam: id, user: userId });
    if (!se) return res.status(404).json({ ok: false, message: "StudentExam not found" });
    if (se.status === "submitted") return res.status(400).json({ ok: false, message: "Already submitted" });

    const now = new Date();
    const examEnd = new Date(new Date(exam.startAt).getTime() + (Number(exam.durationMin) || 0) * 60000);
    if (now > examEnd) { /* yine de kapatıyoruz */ }

    const qMap = {};
    const qIds = se.answers.map((a) => a.question);
    const qDocs = await Question.find({ _id: { $in: qIds } }).lean();
    qDocs.forEach((q) => (qMap[String(q._id)] = q));

    const partsAgg = { I:{correct:0,wrong:0,blank:0}, II:{correct:0,wrong:0,blank:0}, III:{correct:0,wrong:0,blank:0} };

    for (const ans of se.answers) {
      const q = qMap[String(ans.question)];
      const partKey = ans.part;
      if (ans.type === "test") {
        if (!ans.choice) partsAgg[partKey].blank++;
        else if ((q?.correctKey || q?.correctAnswer) && ans.choice === (q.correctKey || q.correctAnswer)) partsAgg[partKey].correct++;
        else partsAgg[partKey].wrong++;
      } else {
        if (!(ans.text && ans.text.trim().length)) partsAgg[partKey].blank++;
      }
    }

    const scoreParts = [
      { type: "I", correct: partsAgg.I.correct, wrong: partsAgg.I.wrong },
      { type: "II", correct: partsAgg.II.correct, wrong: partsAgg.II.wrong },
      { type: "III", correct: partsAgg.III.correct, wrong: partsAgg.III.wrong },
    ];

    const total = calculateExamScore({ grade: exam.grade, parts: scoreParts });
    const partScores = ["I","II","III"].map(t => ({
      type: t,
      correct: partsAgg[t].correct,
      wrong: partsAgg[t].wrong,
      blank: partsAgg[t].blank,
      score: calculateExamScore({
        grade: exam.grade,
        parts: [{ type: t, correct: partsAgg[t].correct, wrong: partsAgg[t].wrong }],
      }),
    }));

    se.status = "submitted";
    se.submittedAt = new Date();
    se.summary = { grade: exam.grade, parts: partScores, totalScore: total };
    await se.save();

    return res.json({ ok: true, studentExam: se, totalScore: total });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Submit error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Review ===================== */
router.get("/:id/review", async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const se = await StudentExam.findOne({ exam: id, user: userId, status: "submitted" })
      .populate("exam")
      .lean();
    if (!se) return res.status(404).json({ ok: false, message: "No submitted exam" });

    const qIds = se.answers.map((a) => a.question);
    const qDocs = await Question.find({ _id: { $in: qIds } }).lean();

    const byId = {};
    qDocs.forEach((q) => (byId[String(q._id)] = q));

    const items = se.answers.map((a, idx) => {
      const q = byId[String(a.question)];
      return {
        no: idx + 1,
        correctKey: q?.correctKey || q?.correctAnswer || null,
        given: a.type === "test" ? a.choice : a.text || "",
        solutionPdfUrl: q?.solutionPdfUrl || null,
      };
    });

    return res.json({ ok: true, exam: se.exam, summary: se.summary, stripe: items });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Review error", error: err.message });
  }
});

/* ===================== ADMIN: Monitor ===================== */
router.get("/:id/monitor", async (req, res) => {
  try {
    const { id } = req.params;

    const list = await StudentExam.find({ exam: id })
      .populate("user", "fullName email")
      .lean();

    const data = list.map((se) => ({
      studentExamId: se._id,
      user: se.user,
      status: se.status,
      startedAt: se.startedAt,
      submittedAt: se.submittedAt,
      summary: se.summary,
      answers: se.answers.map((a, idx) => ({
        no: idx + 1,
        type: a.type,
        choice: a.choice,
        text: a.text ? (a.text.length > 30 ? a.text.slice(0, 30) + "..." : a.text) : "",
      })),
    }));

    return res.json({ ok: true, students: data });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, message: "Monitor error", error: err.message });
  }
});

/* ===================== ÖĞRENCİ: Geçmiş ===================== */
router.get("/my", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const list = await StudentExam.find({ user: userId, status: "submitted" })
      .populate("exam", "title startAt grade")
      .sort({ submittedAt: -1 })
      .lean();

    const items = list.map((se) => ({
      examId: se.exam?._id,
      title: se.exam?.title,
      date: se.exam?.startAt,
      grade: se.exam?.grade,
      totalScore: se.summary?.totalScore ?? 0,
    }));
    return res.json({ ok: true, items });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: "My exams error" });
  }
});

router.get("/history", async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const list = await StudentExam.find({ user: userId, status: "submitted" })
      .sort({ submittedAt: -1 })
      .populate("exam", "title startAt")
      .lean();

    const items = list.map((x) => ({
      examId: String(x.exam?._id),
      title: x.exam?.title || "Sınav",
      submittedAt: x.submittedAt,
      totalScore: x.summary?.totalScore ?? null,
    }));
    res.json({ ok: true, items });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, message: "History error", error: e.message });
  }
});

/* ===================== Detay & Oynatma ===================== */
router.get("/:id", async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.id).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });
    res.json({ ok: true, exam });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, message: "Exam fetch error", error: e.message });
  }
});

router.get("/:id/play", async (req, res) => {
  try {
    const examId = req.params.id;
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ ok: false, message: "Auth required" });

    const exam = await Exam.findById(examId).lean();
    if (!exam) return res.status(404).json({ ok: false, message: "Exam not found" });

    const se = await StudentExam.findOne({ exam: examId, user: userId }).lean();
    if (!se) return res.status(403).json({ ok: false, message: "Sınav başlatılmamış" });
    if (se.status === "submitted") return res.status(403).json({ ok: false, message: "Sınav tamamlandı" });

    const qIds = se.answers.map((a) => a.question);
    const qs = await Question.find({ _id: { $in: qIds } })
      .select("_id type part text imageUrl options correctKey correctAnswer")
      .lean();

    const byId = {};
    qs.forEach((q) => (byId[String(q._id)] = q));

    const ordered = se.answers.map((a, idx) => {
      const q = byId[String(a.question)];
      return {
        no: idx + 1,
        questionId: String(a.question),
        type: q?.type || a.type,
        part: q?.part || a.part,
        text: q?.text || "",
        imageUrl: q?.imageUrl || null,
        options: Array.isArray(q?.options) ? q.options : ["A","B","C","D","E"],
      };
    });

    return res.json({
      ok: true,
      exam: { _id: exam._id, title: exam.title, startAt: exam.startAt, durationMin: exam.durationMin },
      items: ordered,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, message: "Play error", error: e.message });
  }
});

module.exports = router;
