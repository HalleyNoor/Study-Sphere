// src/components/ChatbotPage.js  ── FULL REPLACEMENT
import React, { useState, useEffect, useRef } from 'react';
import './chatbot.css';
import './chatbot_rag.css';
import MessageBubble from './MessageBubble';
import AnimatedBot from './AnimatedBot';
import { chatbot as chatbotApi, notes as notesApi, chatSessions as sessionsApi, queries as queriesApi } from '../services/api';
import { authStorage } from '../services/auth';

const TABS = { GENERAL: 'GENERAL', RAG: 'RAG' };

/**
 * CHATBOT PAGE (src/components/ChatbotPage.js)
 * Purpose: This is the main interface where students interact with the AI.
 * It handles:
 * 1. General AI Q&A (General Mode)
 * 2. Note-based Q&A (RAG Mode)
 * 3. Chat History (Sessions)
 * 4. Admin Escalation (Asking the admin if AI fails)
 */
const ChatbotPage = () => {
  const currentUser = authStorage.getUser() || {};

  // ── Active session ──────────────────────────────────────────────────────────
  const [sessionId, setSessionId]     = useState(null);
  const [sessions, setSessions]       = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  // ── Chat state ──────────────────────────────────────────────────────────────
  const [activeTab, setActiveTab]     = useState(TABS.GENERAL);
  const [messages, setMessages]       = useState([
    { id: 1, sender: 'bot', text: "Hi! I'm your study assistant. How can I help you today?" },
  ]);
  const [inputValue, setInputValue]   = useState('');
  const [isBotTyping, setIsBotTyping] = useState(false);

  // ── RAG ─────────────────────────────────────────────────────────────────────
  const [availableNotes, setAvailableNotes]   = useState([]);
  const [selectedNoteId, setSelectedNoteId] = useState(null);
  const [isNotesExpanded, setIsNotesExpanded] = useState(false); // New: for collapsible notes
  const [notesLoading, setNotesLoading]       = useState(false);
  const [needsEscalation, setNeedsEscalation] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [notifyEmail, setNotifyEmail] = useState(currentUser.email || '');

  const messagesEndRef = useRef(null);

  // ── Auto-scroll ─────────────────────────────────────────────────────────────
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isBotTyping]);

  // ── Load sessions sidebar on mount ─────────────────────────────────────────
  useEffect(() => {
    loadSessions();
  }, []);

  // ── Load notes when RAG tab opens ──────────────────────────────────────────
  useEffect(() => {
    if (activeTab === TABS.RAG && availableNotes.length === 0) {
      fetchNotes();
    }
  }, [activeTab, availableNotes.length]);

  const loadSessions = async () => {
    setSessionsLoading(true);
    try {
      const data = await sessionsApi.list();
      setSessions(data);
    } catch (e) {
      console.error('Failed to load sessions:', e);
    } finally {
      setSessionsLoading(false);
    }
  };

  const fetchNotes = async () => {
    setNotesLoading(true);
    try {
      const data = await notesApi.list();
      setAvailableNotes(data);
    } catch (e) {
      console.error('Failed to load notes:', e);
    } finally {
      setNotesLoading(false);
    }
  };

  // ── Load a past session ─────────────────────────────────────────────────────
  const loadSession = async (session) => {
    try {
      const data = await sessionsApi.get(session.id);
      setSessionId(data.id);
      setActiveTab(data.mode || TABS.GENERAL);

      // Convert DB messages to UI format
      const uiMessages = data.messages.map((m) => ({
        id:     m.id,
        sender: m.role === 'assistant' ? 'bot' : 'user',
        text:   m.content,
      }));
      setMessages(uiMessages.length > 0 ? uiMessages : [
        { id: Date.now(), sender: 'bot', text: "Hi! I'm your study assistant. How can I help you today?" },
      ]);
    } catch (e) {
      console.error('Failed to load session:', e);
    }
  };

  // ── Start a fresh chat ──────────────────────────────────────────────────────
  const startNewChat = () => {
    setSessionId(null);
    setMessages([
      { id: Date.now(), sender: 'bot', text: "Hi! I'm your study assistant. How can I help you today?" },
    ]);
    setInputValue('');
    setSelectedNoteId(null);
  };

  // ── Delete a session ────────────────────────────────────────────────────────
  const deleteSession = async (e, targetSessionId) => {
    e.stopPropagation();
    try {
      await sessionsApi.delete(targetSessionId);
      setSessions((prev) => prev.filter((s) => s.id !== targetSessionId));
      if (sessionId === targetSessionId) startNewChat();
    } catch (e) {
      console.error('Failed to delete session:', e);
    }
  };

  const toggleNoteSelection = (id) => {
    setSelectedNoteId((prev) => (prev === id ? null : id));
  };

  const addMessage = (msg) => {
    setMessages((prev) => [...prev, msg]);
  };

  // ── Send message ────────────────────────────────────────────────────────────
  /**
   * Function: handleSend
   * Purpose: Triggered when the student clicks "Send" or presses Enter.
   * Logic:
   * 1. Adds the student's message to the chat list.
   * 2. Sends the question + selected note ID to the backend.
   * 3. If the backend says "I don't know", it shows the "Ask Admin" options.
   */
  const handleSend = async () => {
    const trimmed = inputValue.trim();
    if (!trimmed) return;

    if (activeTab === TABS.RAG && !selectedNoteId) {
      addMessage({
        id: Date.now(), sender: 'bot',
        text: 'Please select at least one note from the panel before asking in RAG mode.',
      });
      return;
    }

    addMessage({ id: Date.now(), sender: 'user', text: trimmed });
    setInputValue('');
    setIsBotTyping(true);
    setNeedsEscalation(false);

    try {
      const payload = {
        message:           trimmed,
        mode:              activeTab,
        selected_note_ids: activeTab === TABS.RAG && selectedNoteId ? [selectedNoteId] : [],
        session_id:        sessionId || null,
      };

      const data = await chatbotApi.send(payload);

      // Save returned session_id (needed for new sessions)
      if (data.session_id && !sessionId) {
        setSessionId(data.session_id);
        // Refresh sidebar to show new session
        loadSessions();
      } else if (data.session_id) {
        // Refresh to update title / last message in sidebar
        loadSessions();
      }

      addMessage({
        id:      Date.now() + 1,
        sender:  'bot',
        text:    data.reply || data.response || 'No response received.',
        sources: data.sources || [],
      });
      if (data.unanswered) {
        setNeedsEscalation(true);
        setPendingQuestion(trimmed);
        addMessage({
          id: Date.now() + 3,
          sender: 'bot',
          text: "I don't have this answer right now. Please share your email below and submit this query. Admin will research it and email you the answer.",
        });
      }
    } catch (e) {
      addMessage({
        id:     Date.now() + 1,
        sender: 'bot',
        text:   `Sorry, I encountered an error: ${e.message || 'Please try again.'}`,
      });
    } finally {
      setIsBotTyping(false);
    }
  };

  /**
   * Function: handleEscalateQuery
   * Purpose: Sends the unanswered question to the Admin Queue.
   * Why: This is used when the AI doesn't have the answer in the notes.
   */
  const handleEscalateQuery = async () => {
    if (!pendingQuestion) return;
    const email = notifyEmail.trim();
    const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!isValidEmail) {
      addMessage({
        id: Date.now() + 2,
        sender: 'bot',
        text: 'Please enter a valid email address so admin can send you the answer.',
      });
      return;
    }

    try {
      await queriesApi.submit({ question: pendingQuestion, student_email: email });
      addMessage({
        id: Date.now() + 2,
        sender: 'bot',
        text: 'Your question is now in the admin queue. You will receive an email update within 30 minutes, InshaAllah.',
      });
      setNeedsEscalation(false);
      setPendingQuestion('');
    } catch (e) {
      addMessage({
        id: Date.now() + 2,
        sender: 'bot',
        text: `Could not submit query right now: ${e.message}`,
      });
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const formatDate = (dateStr) => {
    const d = new Date(dateStr);
    const now = new Date();
    const diffDays = Math.floor((now - d) / 86400000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    if (diffDays < 7)  return `${diffDays} days ago`;
    return d.toLocaleDateString();
  };

  return (
    <div className="chatbot-page">
      <div className="chatbot-container" style={{ display: 'flex', gap: 0 }}>

        {/* ── History Sidebar ──────────────────────────────────────────────── */}
        <aside className={`chat-history-sidebar ${sidebarOpen ? 'open' : 'closed'}`}>
          <div className="sidebar-header">
            <span className="sidebar-title">Chat History</span>
            <button className="sidebar-toggle" onClick={() => setSidebarOpen(false)}>X</button>
          </div>

          <button className="new-chat-btn" onClick={startNewChat}>
            New Chat
          </button>

          <div className="session-list">
            {sessionsLoading && <p className="sidebar-hint">Loading…</p>}
            {!sessionsLoading && sessions.length === 0 && (
              <p className="sidebar-hint">No chat history yet.</p>
            )}
            {sessions.map((s) => (
              <div
                key={s.id}
                className={`session-item ${s.id === sessionId ? 'active' : ''}`}
                onClick={() => loadSession(s)}
              >
                <div className="session-item-top">
                  <span className="session-mode-badge">{s.mode}</span>
                  <span className="session-date">{formatDate(s.updated_at)}</span>
                </div>
                <p className="session-title">{s.title}</p>
                <p className="session-preview">{s.last_message}</p>
                <button
                  className="session-delete-btn"
                  onClick={(e) => deleteSession(e, s.id)}
                  title="Delete chat"
                >Del</button>
              </div>
            ))}
          </div>
        </aside>

        {/* ── Main Chat Panel ──────────────────────────────────────────────── */}
        <div className="chat-panel" style={{ flex: 1 }}>
          <header className="chat-header">
            <div className="chat-header-left">
              {!sidebarOpen && (
                <button
                  className="sidebar-open-btn"
                  onClick={() => setSidebarOpen(true)}
                  title="Show history"
                >Menu</button>
              )}
              <AnimatedBot />
              <div>
                <h1 className="chat-title">Chatbot Assistant</h1>
                <p className="chat-subtitle">
                  {currentUser.firstName} · Class {currentUser.class_name}
                  {sessionId && <span className="session-indicator"> · Session active</span>}
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <div className="chat-tabs">
                <button
                  className={`chat-tab ${activeTab === TABS.GENERAL ? 'active' : ''}`}
                  onClick={() => setActiveTab(TABS.GENERAL)}
                >General Q&A</button>
                <button
                  className={`chat-tab ${activeTab === TABS.RAG ? 'active' : ''}`}
                  onClick={() => setActiveTab(TABS.RAG)}
                >RAG Mode</button>
              </div>
            </div>
          </header>

          {/* RAG notes panel - TOP DOWNFALL DROPDOWN */}
          {activeTab === TABS.RAG && (
            <div className={`rag-notes-dropdown ${isNotesExpanded ? 'is-open' : 'is-closed'}`}>
              <button 
                className="notes-dropdown-header"
                onClick={() => setIsNotesExpanded(!isNotesExpanded)}
                type="button"
              >
                <div className="notes-header-left">
                  <span className="notes-icon">📚</span>
                  <span className="notes-title">
                    {selectedNoteId 
                      ? `Selected: ${availableNotes.find(n => n.id === selectedNoteId)?.title || 'Note'}`
                      : 'Select a note to reference'}
                  </span>
                </div>
                <div className="notes-header-right">
                  {selectedNoteId && <span className="selection-badge">Active</span>}
                  <span className="dropdown-arrow">{isNotesExpanded ? '▲' : '▼'}</span>
                </div>
              </button>

              <div className="notes-dropdown-content">
                {notesLoading ? (
                  <p className="dropdown-loading">Loading your notes...</p>
                ) : (
                  <div className="dropdown-notes-list">
                    {availableNotes.map((note) => (
                      <label 
                        key={note.id} 
                        className={`dropdown-note-item ${selectedNoteId === note.id ? 'selected' : ''}`}
                      >
                        <input
                          type="radio"
                          name="selected-rag-note"
                          checked={selectedNoteId === note.id}
                          onChange={() => {
                            toggleNoteSelection(note.id);
                            setIsNotesExpanded(false); // Auto-close on select
                          }}
                          className="note-radio-hidden"
                        />
                        <div className="note-item-layout">
                          <span className="note-radio-visual"></span>
                          <div className="note-text-stack">
                            <span className="note-name">{note.title}</span>
                            <span className="note-meta">{note.subject} · {note.class_name}</span>
                          </div>
                        </div>
                      </label>
                    ))}
                    {availableNotes.length === 0 && (
                      <p className="no-notes-found">No notes found for this subject.</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Messages */}
          <div className="chat-messages">
            {messages.map((msg) => (
              <MessageBubble
                key={msg.id}
                sender={msg.sender}
                text={msg.text}
                sources={msg.sources}
              />
            ))}
            {isBotTyping && <MessageBubble sender="bot" isTyping text="Typing…" />}
            <div ref={messagesEndRef} />
          </div>

          {/* Input Area */}

          {/* Input */}
          <div className="chat-input-area">
            <textarea
              className="chat-input"
              placeholder={
                activeTab === TABS.GENERAL
                  ? 'Ask me anything…'
                  : 'Ask about your selected notes…'
              }
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', justifyContent: 'center' }}>
              <button
                className="chat-send-btn"
                onClick={handleSend}
                disabled={isBotTyping || !inputValue.trim()}
              >
                Send
              </button>
              <button
                className="chat-send-btn"
                onClick={() => {
                  if (!inputValue.trim() && !pendingQuestion) {
                    addMessage({
                      id: Date.now(),
                      sender: 'bot',
                      text: 'Please type your question in the box first, then click "Ask Admin".'
                    });
                    return;
                  }
                  setPendingQuestion(inputValue.trim() || pendingQuestion);
                  setNeedsEscalation(true);
                }}
                style={{ background: 'linear-gradient(135deg, #475569, #334155)', fontSize: '0.7rem', padding: '0.35rem 0.8rem', opacity: isBotTyping ? 0.5 : 1 }}
                disabled={isBotTyping}
                title="Send your question directly to the Admin"
              >
                Ask Admin
              </button>
            </div>
          </div>
          {needsEscalation && (
            <div style={{ padding: '0.65rem 1rem', borderTop: '1px solid rgba(148,163,184,0.2)', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
              <input
                value={notifyEmail}
                onChange={(e) => setNotifyEmail(e.target.value)}
                placeholder="Type your email for admin response"
                style={{ flex: 1, background: '#0f172a', color: '#e2e8f0', border: '1px solid #334155', borderRadius: 8, padding: '0.45rem 0.6rem' }}
              />
              <button className="chat-send-btn" onClick={handleEscalateQuery} style={{ width: 'auto', padding: '0 0.8rem' }}>
                Send to Admin
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ChatbotPage;