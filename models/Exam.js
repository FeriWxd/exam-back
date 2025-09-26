//Exam.js
const mongoose = require("mongoose");

const ExamSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    grade: { type: String, enum: ["9", "11"], required: true },
    groups: [{ type: String }],

    topicsSelected: [
      {
        section: String,   // BÖLÜM 1 / 2 ...
        subject: String,   // sayisal / geometri
        topics: [String],  // seçilen konular
      },
    ],

    startAt: { type: Date, required: true },
    durationMin: { type: Number, required: true },

    parts: [
      {
        type: { type: String, enum: ["I", "II", "III"], required: true },
        format: { type: String, enum: ["test", "open"], required: true },
        questions: [{ type: mongoose.Schema.Types.ObjectId, ref: "Question" }],
        rules: {
          subject: String,
          difficulty: String,
          count: Number,
        },
        weightCoeff: { type: Number, default: 1 },
      },
    ],

    version: { type: Number, default: 1 },
    seed: { type: Number, default: () => Math.floor(Math.random() * 100000) },
    status: { type: String, enum: ["draft", "published", "completed"], default: "draft" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Exam", ExamSchema);
