//+------------------------------------------------------------------+
//| XAU_AI_Bridge.mq5                                                 |
//| Penghubung MetaTrader 5 <-> AI Trading Agents (XAUUSD + BTCUSD)   |
//|                                                                   |
//| Pasang 1 EA per chart: satu di chart XAUUSD (Magic 240777), satu  |
//| di chart BTCUSD (Magic 240778). Server mengenali market dari nama |
//| simbol (XAU/GOLD, BTC/BITCOIN) atau dari input Market.            |
//|                                                                   |
//| EA ini TIDAK menganalisa apa pun. Setiap beberapa detik ia        |
//| mengirim info akun, harga XAUUSD, posisi & order ke web, lalu     |
//| menjalankan perintah yang dikirim balik (OPEN / MODIFY / CLOSE /  |
//| CANCEL).                                                          |
//|                                                                   |
//| Pengaman di sisi EA (berlaku walaupun server salah):              |
//|  - akun REAL ditolak kecuali AllowRealAccount = true              |
//|  - lot per order maks MaxLotPerOrder (0.02)                        |
//|  - posisi+order bot maks MaxLayers (5)                             |
//|  - hanya menyentuh order/posisi dengan MagicNumber ini            |
//|                                                                   |
//| Wajib: Tools > Options > Expert Advisors > centang                |
//| "Allow WebRequest for listed URL" dan tambahkan alamat server     |
//| (mis. http://127.0.0.1). WebRequest MT5 hanya bisa port 80/443.   |
//+------------------------------------------------------------------+
#property copyright "XAUUSD AI Auto Trading"
#property version   "2.00"

#include <Trade\Trade.mqh>

input string ServerURL        = "http://127.0.0.1/api/bridge/sync"; // Alamat bridge (lihat dashboard)
input string BotToken         = "";       // Token dari dashboard web
input string TradeSymbol      = "";       // Kosong = simbol chart (XAUUSD / XAUUSDm / GOLD ...)
input string Market           = "";       // Kosong = otomatis dari simbol; atau XAUUSD / BTCUSD
input long   MagicNumber      = 240777;   // XAUUSD 240777, BTCUSD 240778 (harus sama dengan dashboard)
input int    PollSeconds      = 2;        // Interval sinkron
input int    SlippagePoints   = 50;       // Deviasi maks order market (point)
input bool   AllowRealAccount = false;    // Kunci demo: false = akun real TIDAK boleh dibuka posisi
input double MaxLotPerOrder   = 0.02;     // Batas lot per layer
input int    MaxLayers        = 5;        // Batas jumlah layer (posisi + pending)

CTrade   trade;
string   g_sym;
string   g_results[];       // hasil perintah, dikirim pada sync berikutnya
string   g_done[];          // id perintah yang sudah dijalankan (anti dobel)
string   g_lastError = "";
datetime g_lastOk = 0;
int      g_okCount = 0;

string ClosedDeals(const int dg); // didefinisikan di bawah

//+------------------------------------------------------------------+
int OnInit()
  {
   g_sym = (TradeSymbol == "" ? _Symbol : TradeSymbol);
   if(!SymbolSelect(g_sym, true))
     {
      Alert("XAU_AI_Bridge: simbol ", g_sym, " tidak ada di Market Watch");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(StringLen(BotToken) < 8)
     {
      Alert("XAU_AI_Bridge: isi BotToken (lihat dashboard web, bagian 'Pasang EA')");
      return(INIT_PARAMETERS_INCORRECT);
     }
   trade.SetExpertMagicNumber((ulong)MagicNumber);
   trade.SetDeviationInPoints(SlippagePoints);
   trade.SetTypeFillingBySymbol(g_sym);
   trade.SetAsyncMode(false);
   EventSetMillisecondTimer(MathMax(1, PollSeconds) * 1000);
   ShowStatus();
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }

void OnTimer()
  {
   Sync();
  }

//+------------------------------------------------------------------+
//| JSON helpers                                                      |
//+------------------------------------------------------------------+
string J(const string s)
  {
   string r = s;
   StringReplace(r, "\\", "\\\\");
   StringReplace(r, "\"", "\\\"");
   StringReplace(r, "\n", " ");
   StringReplace(r, "\r", " ");
   return("\"" + r + "\"");
  }
string N(const double v, const int d = 2) { return(DoubleToString(v, d)); }
string B(const bool v) { return(v ? "true" : "false"); }

string TradeModeText()
  {
   long m = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(m == ACCOUNT_TRADE_MODE_DEMO)    return("demo");
   if(m == ACCOUNT_TRADE_MODE_CONTEST) return("contest");
   return("real");
  }
bool IsDemo() { return(AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO); }
// layer butuh akun hedging (di akun netting semua layer menyatu jadi satu posisi)
bool IsHedging() { return(AccountInfoInteger(ACCOUNT_MARGIN_MODE) == ACCOUNT_MARGIN_MODE_RETAIL_HEDGING); }

string OrderTypeText(const long t)
  {
   switch((int)t)
     {
      case ORDER_TYPE_BUY_LIMIT:  return("BUY_LIMIT");
      case ORDER_TYPE_SELL_LIMIT: return("SELL_LIMIT");
      case ORDER_TYPE_BUY_STOP:   return("BUY_STOP");
      case ORDER_TYPE_SELL_STOP:  return("SELL_STOP");
      case ORDER_TYPE_BUY:        return("BUY");
      case ORDER_TYPE_SELL:       return("SELL");
     }
   return("OTHER");
  }

//+------------------------------------------------------------------+
//| Snapshot -> JSON                                                  |
//+------------------------------------------------------------------+
string BuildBody()
  {
   int dg = (int)SymbolInfoInteger(g_sym, SYMBOL_DIGITS);
   MqlTick tk;
   SymbolInfoTick(g_sym, tk);

   bool tradeAllowed = TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) && MQLInfoInteger(MQL_TRADE_ALLOWED)
                       && AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) && AccountInfoInteger(ACCOUNT_TRADE_EXPERT);

   string s = "{";
   s += "\"ea\":{\"version\":\"2.00\",\"market\":" + J(Market) + ",\"magic\":" + IntegerToString(MagicNumber) + ",\"allow_real\":" + B(AllowRealAccount) + "},";
   s += "\"account\":{";
   s += "\"login\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN));
   s += ",\"server\":" + J(AccountInfoString(ACCOUNT_SERVER));
   s += ",\"company\":" + J(AccountInfoString(ACCOUNT_COMPANY));
   s += ",\"currency\":" + J(AccountInfoString(ACCOUNT_CURRENCY));
   s += ",\"trade_mode\":" + J(TradeModeText());
   s += ",\"leverage\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LEVERAGE));
   s += ",\"balance\":" + N(AccountInfoDouble(ACCOUNT_BALANCE));
   s += ",\"equity\":" + N(AccountInfoDouble(ACCOUNT_EQUITY));
   s += ",\"margin_free\":" + N(AccountInfoDouble(ACCOUNT_MARGIN_FREE));
   s += ",\"trade_allowed\":" + B(tradeAllowed);
   s += ",\"hedging\":" + B(IsHedging());
   s += "},";

   s += "\"symbol\":{";
   s += "\"name\":" + J(g_sym);
   s += ",\"bid\":" + N(tk.bid, dg) + ",\"ask\":" + N(tk.ask, dg);
   s += ",\"tick_time\":" + IntegerToString((long)tk.time - (long)(TimeTradeServer() - TimeGMT()));  // ke UTC
   s += ",\"digits\":" + IntegerToString(dg);
   s += ",\"point\":" + N(SymbolInfoDouble(g_sym, SYMBOL_POINT), dg);
   s += ",\"stops_level\":" + IntegerToString(SymbolInfoInteger(g_sym, SYMBOL_TRADE_STOPS_LEVEL));
   s += ",\"contract_size\":" + N(SymbolInfoDouble(g_sym, SYMBOL_TRADE_CONTRACT_SIZE));
   s += ",\"vol_min\":" + N(SymbolInfoDouble(g_sym, SYMBOL_VOLUME_MIN));
   s += ",\"vol_step\":" + N(SymbolInfoDouble(g_sym, SYMBOL_VOLUME_STEP));
   s += "},";

   // posisi di simbol ini (server sendiri memilah magic / komentar bot)
   s += "\"positions\":[";
   int n = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0 || PositionGetString(POSITION_SYMBOL) != g_sym) continue;
      if(n++ > 0) s += ",";
      s += "{\"ticket\":" + IntegerToString((long)t);
      s += ",\"type\":" + J(PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? "BUY" : "SELL");
      s += ",\"volume\":" + N(PositionGetDouble(POSITION_VOLUME));
      s += ",\"price_open\":" + N(PositionGetDouble(POSITION_PRICE_OPEN), dg);
      s += ",\"sl\":" + N(PositionGetDouble(POSITION_SL), dg);
      s += ",\"tp\":" + N(PositionGetDouble(POSITION_TP), dg);
      s += ",\"profit\":" + N(PositionGetDouble(POSITION_PROFIT));
      s += ",\"swap\":" + N(PositionGetDouble(POSITION_SWAP));
      s += ",\"time\":" + IntegerToString((long)PositionGetInteger(POSITION_TIME) - (long)(TimeTradeServer() - TimeGMT()));
      s += ",\"magic\":" + IntegerToString(PositionGetInteger(POSITION_MAGIC));
      s += ",\"comment\":" + J(PositionGetString(POSITION_COMMENT)) + "}";
     }
   s += "],";

   s += "\"orders\":[";
   n = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
     {
      ulong t = OrderGetTicket(i);
      if(t == 0 || OrderGetString(ORDER_SYMBOL) != g_sym) continue;
      if(n++ > 0) s += ",";
      s += "{\"ticket\":" + IntegerToString((long)t);
      s += ",\"type\":" + J(OrderTypeText(OrderGetInteger(ORDER_TYPE)));
      s += ",\"volume\":" + N(OrderGetDouble(ORDER_VOLUME_CURRENT));
      s += ",\"price\":" + N(OrderGetDouble(ORDER_PRICE_OPEN), dg);
      s += ",\"sl\":" + N(OrderGetDouble(ORDER_SL), dg);
      s += ",\"tp\":" + N(OrderGetDouble(ORDER_TP), dg);
      s += ",\"time_setup\":" + IntegerToString((long)OrderGetInteger(ORDER_TIME_SETUP) - (long)(TimeTradeServer() - TimeGMT()));
      s += ",\"magic\":" + IntegerToString(OrderGetInteger(ORDER_MAGIC));
      s += ",\"comment\":" + J(OrderGetString(ORDER_COMMENT)) + "}";
     }
   s += "],";

   // hasil (profit + swap + komisi) semua deal yang ditutup hari ini (hari server broker)
   datetime now = TimeTradeServer();
   double closed = 0;
   int deals = 0;
   if(HistorySelect(now - (now % 86400), now + 60))
     {
      for(int i = HistoryDealsTotal() - 1; i >= 0; i--)
        {
         ulong d = HistoryDealGetTicket(i);
         long entry = HistoryDealGetInteger(d, DEAL_ENTRY);
         if(entry != DEAL_ENTRY_OUT && entry != DEAL_ENTRY_INOUT && entry != DEAL_ENTRY_OUT_BY) continue;
         closed += HistoryDealGetDouble(d, DEAL_PROFIT) + HistoryDealGetDouble(d, DEAL_SWAP) + HistoryDealGetDouble(d, DEAL_COMMISSION);
         deals++;
        }
     }
   s += "\"today\":{\"closed_profit\":" + N(closed) + ",\"deals\":" + IntegerToString(deals) + "},";
   s += "\"closed\":" + ClosedDeals(dg) + ",";

   s += "\"results\":[";
   for(int i = 0; i < ArraySize(g_results); i++) s += (i > 0 ? "," : "") + g_results[i];
   s += "]}";
   return(s);
  }

//+------------------------------------------------------------------+
//| Deal penutupan posisi bot (3 hari terakhir): dipakai server untuk |
//| mencatat hasil setup (TP / SL / ditutup) dan profit di jurnal.     |
//+------------------------------------------------------------------+
string DealReason(const long r)
  {
   if(r == DEAL_REASON_TP) return("TP");
   if(r == DEAL_REASON_SL) return("SL");
   if(r == DEAL_REASON_SO) return("SO");
   if(r == DEAL_REASON_EXPERT) return("EXPERT");
   return("CLIENT");
  }
string ClosedDeals(const int dg)
  {
   string s = "[";
   int n = 0;
   datetime now = TimeTradeServer();
   if(HistorySelect(now - 3 * 86400, now + 60))
     {
      for(int i = HistoryDealsTotal() - 1; i >= 0 && n < 60; i--)
        {
         ulong d = HistoryDealGetTicket(i);
         if(HistoryDealGetInteger(d, DEAL_MAGIC) != MagicNumber || HistoryDealGetString(d, DEAL_SYMBOL) != g_sym) continue;
         long entry = HistoryDealGetInteger(d, DEAL_ENTRY);
         if(entry != DEAL_ENTRY_OUT && entry != DEAL_ENTRY_INOUT && entry != DEAL_ENTRY_OUT_BY) continue;
         if(n++ > 0) s += ",";
         s += "{\"deal\":" + IntegerToString((long)d);
         s += ",\"position\":" + IntegerToString(HistoryDealGetInteger(d, DEAL_POSITION_ID));
         s += ",\"price\":" + N(HistoryDealGetDouble(d, DEAL_PRICE), dg);
         s += ",\"profit\":" + N(HistoryDealGetDouble(d, DEAL_PROFIT));
         s += ",\"swap\":" + N(HistoryDealGetDouble(d, DEAL_SWAP));
         s += ",\"commission\":" + N(HistoryDealGetDouble(d, DEAL_COMMISSION));
         s += ",\"reason\":" + J(DealReason(HistoryDealGetInteger(d, DEAL_REASON)));
         s += ",\"time\":" + IntegerToString((long)HistoryDealGetInteger(d, DEAL_TIME) - (long)(TimeTradeServer() - TimeGMT())) + "}";
        }
     }
   return(s + "]");
  }

//+------------------------------------------------------------------+
//| HTTP round trip                                                   |
//+------------------------------------------------------------------+
void Sync()
  {
   string body = BuildBody();
   int sentResults = ArraySize(g_results);
   char data[], res[];
   string resHeaders;
   int len = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8);
   if(len > 0) ArrayResize(data, len - 1); // buang terminator null
   string headers = "Content-Type: application/json\r\nX-Bot-Token: " + BotToken + "\r\n";

   ResetLastError();
   int code = WebRequest("POST", ServerURL, headers, 5000, data, res, resHeaders);
   if(code == -1)
     {
      int err = GetLastError();
      g_lastError = (err == 4014)
                    ? "WebRequest ditolak: tambahkan alamat server di Tools > Options > Expert Advisors"
                    : "Server tidak terjangkau (error " + IntegerToString(err) + ") - web sudah jalan?";
      ShowStatus();
      return;
     }
   string text = CharArrayToString(res, 0, WHOLE_ARRAY, CP_UTF8);
   if(code != 200)
     {
      g_lastError = "HTTP " + IntegerToString(code) + ": " + StringSubstr(text, 0, 120);
      ShowStatus();
      return;
     }
   // server sudah menerima hasil yang tadi dikirim
   if(sentResults > 0)
     {
      int left = ArraySize(g_results) - sentResults;
      for(int i = 0; i < left; i++) g_results[i] = g_results[i + sentResults];
      ArrayResize(g_results, MathMax(0, left));
     }
   g_lastError = "";
   g_lastOk = TimeLocal();
   g_okCount++;

   string lines[];
   int nl = StringSplit(text, '\n', lines);
   for(int i = 0; i < nl; i++)
     {
      string ln = lines[i];
      StringTrimRight(ln);
      StringTrimLeft(ln);
      if(StringFind(ln, "CMD|") == 0) RunCommand(ln);
     }
   ShowStatus();
  }

//+------------------------------------------------------------------+
//| Commands                                                          |
//+------------------------------------------------------------------+
bool AlreadyDone(const string id)
  {
   for(int i = 0; i < ArraySize(g_done); i++) if(g_done[i] == id) return(true);
   return(false);
  }
void MarkDone(const string id)
  {
   int n = ArraySize(g_done);
   if(n >= 300) { for(int i = 0; i < n - 1; i++) g_done[i] = g_done[i + 1]; g_done[n - 1] = id; return; }
   ArrayResize(g_done, n + 1);
   g_done[n] = id;
  }
void AddResult(const string id, const bool ok, const long retcode, const string msg, const ulong ticket)
  {
   int n = ArraySize(g_results);
   ArrayResize(g_results, n + 1);
   g_results[n] = "{\"id\":" + J(id) + ",\"ok\":" + B(ok) + ",\"retcode\":" + IntegerToString(retcode)
                  + ",\"message\":" + J(msg) + ",\"ticket\":" + IntegerToString((long)ticket) + "}";
  }

int BotLayers()
  {
   int n = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t != 0 && PositionGetString(POSITION_SYMBOL) == g_sym && PositionGetInteger(POSITION_MAGIC) == MagicNumber) n++;
     }
   for(int i = OrdersTotal() - 1; i >= 0; i--)
     {
      ulong t = OrderGetTicket(i);
      if(t != 0 && OrderGetString(ORDER_SYMBOL) == g_sym && OrderGetInteger(ORDER_MAGIC) == MagicNumber) n++;
     }
   return(n);
  }

bool TradeOk()
  {
   uint rc = trade.ResultRetcode();
   return(rc == TRADE_RETCODE_DONE || rc == TRADE_RETCODE_PLACED || rc == TRADE_RETCODE_DONE_PARTIAL);
  }

void RunCommand(const string line)
  {
   string p[];
   int n = StringSplit(line, '|', p);
   if(n < 9) return;
   string id = p[1], action = p[2], type = p[3];
   double vol = StringToDouble(p[4]);
   int dg = (int)SymbolInfoInteger(g_sym, SYMBOL_DIGITS);
   double price = NormalizeDouble(StringToDouble(p[5]), dg);
   double sl = NormalizeDouble(StringToDouble(p[6]), dg);
   double tp = NormalizeDouble(StringToDouble(p[7]), dg);
   ulong ticket = (ulong)StringToInteger(p[8]);
   string comment = (n > 9 ? p[9] : "");
   if(AlreadyDone(id)) return;
   MarkDone(id);

   if(action == "OPEN")
     {
      if(!IsDemo() && !AllowRealAccount) { AddResult(id, false, 0, "Kunci demo EA: akun real", 0); return; }
      if(!IsHedging()) { AddResult(id, false, 0, "Akun netting: layer butuh akun hedging", 0); return; }
      if(vol <= 0 || vol > MaxLotPerOrder + 1e-9) { AddResult(id, false, 0, "Lot di atas batas EA", 0); return; }
      if(BotLayers() >= MaxLayers) { AddResult(id, false, 0, "Sudah " + IntegerToString(MaxLayers) + " layer", 0); return; }
      bool sent = false;
      if(type == "BUY")             sent = trade.Buy(vol, g_sym, 0, sl, tp, comment);
      else if(type == "SELL")       sent = trade.Sell(vol, g_sym, 0, sl, tp, comment);
      else if(type == "BUY_LIMIT")  sent = trade.BuyLimit(vol, price, g_sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "SELL_LIMIT") sent = trade.SellLimit(vol, price, g_sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "BUY_STOP")   sent = trade.BuyStop(vol, price, g_sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "SELL_STOP")  sent = trade.SellStop(vol, price, g_sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else { AddResult(id, false, 0, "Tipe order tidak dikenal: " + type, 0); return; }
      bool ok = sent && TradeOk();
      ulong tk = trade.ResultOrder();
      AddResult(id, ok, trade.ResultRetcode(), trade.ResultRetcodeDescription(), tk);
      PrintFormat("XAU_AI_Bridge %s %s %.2f @ %.2f SL %.2f TP %.2f -> %s (%u)", action, type, vol, price, sl, tp, trade.ResultRetcodeDescription(), trade.ResultRetcode());
     }
   else if(action == "MODIFY")
     {
      if(!PositionSelectByTicket(ticket) || PositionGetInteger(POSITION_MAGIC) != MagicNumber) { AddResult(id, false, 0, "Posisi tidak ada", ticket); return; }
      bool ok = trade.PositionModify(ticket, sl, tp) && TradeOk();
      AddResult(id, ok, trade.ResultRetcode(), trade.ResultRetcodeDescription(), ticket);
     }
   else if(action == "CLOSE")
     {
      if(!PositionSelectByTicket(ticket) || PositionGetInteger(POSITION_MAGIC) != MagicNumber) { AddResult(id, false, 0, "Posisi tidak ada", ticket); return; }
      bool ok = trade.PositionClose(ticket) && TradeOk();
      AddResult(id, ok, trade.ResultRetcode(), trade.ResultRetcodeDescription(), ticket);
     }
   else if(action == "CANCEL")
     {
      if(!OrderSelect(ticket) || OrderGetInteger(ORDER_MAGIC) != MagicNumber) { AddResult(id, false, 0, "Order tidak ada", ticket); return; }
      bool ok = trade.OrderDelete(ticket) && TradeOk();
      AddResult(id, ok, trade.ResultRetcode(), trade.ResultRetcodeDescription(), ticket);
     }
   else AddResult(id, false, 0, "Perintah tidak dikenal: " + action, ticket);
  }

//+------------------------------------------------------------------+
void ShowStatus()
  {
   string s = "AI Trading Agents Bridge  |  " + g_sym + "  |  magic " + IntegerToString(MagicNumber) + "  |  akun " + TradeModeText();
   if(!IsDemo() && !AllowRealAccount) s += " (KUNCI DEMO: tidak buka posisi)";
   if(!IsHedging()) s += " (NETTING: layer butuh akun hedging)";
   s += "\nServer: " + ServerURL;
   if(g_lastError != "") s += "\n[!] " + g_lastError;
   else if(g_lastOk > 0) s += "\nTerhubung - sinkron terakhir " + TimeToString(g_lastOk, TIME_SECONDS) + " (" + IntegerToString(g_okCount) + "x)";
   else s += "\nMenghubungkan...";
   Comment(s);
  }
//+------------------------------------------------------------------+
