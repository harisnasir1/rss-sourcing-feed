import makeWASocket, {
  WASocket,
  useMultiFileAuthState,
  Browsers,
  DisconnectReason,
  BaileysEventMap,
  BinaryNode,
  fetchLatestWaWebVersion
} from 'baileys'



import P from 'pino';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import { Message_processing } from '../Message_processing/msgpros';
import { GroupManager } from './Group_manager_service';
import {wscontainer} from '../Container/ws_container'


export class WhatsAppClient {
  private sock!: WASocket;
  private saveCreds!: () => Promise<void>;
  private readonly authFolder: string;
  public msg_p:Message_processing|null=null;
  public groupmanager:GroupManager|null=null;
  private messageQueue: any[] = [];
  private isProcessingQueue = false;
  private isReconnecting = false;
  private reconnectries=0;
  private maxretryallowed=6;
  constructor(authFolder: string = 'auth_info') {
  this.authFolder = authFolder;
  }

  public async initialize(): Promise<WASocket> {
    if(this.reconnectries===this.maxretryallowed){
      console.warn("-------------Reach Max retries--------")
      return this.sock
    }
    this.reconnectries=this.reconnectries+1;
    const { state, saveCreds } = await useMultiFileAuthState(this.authFolder);
    this.saveCreds = saveCreds;
    const {version,isLatest,error}=await fetchLatestWaWebVersion();
    console.log('WA version:', version, 'isLatest:', isLatest);
    if(!isLatest && error) console.warn('WA version fetch fell back to bundled version:', error);
    this.sock =  makeWASocket({
      version,
      auth: state,
      logger: P({ level: 'error' }),
      browser: Browsers.ubuntu('ack'),
      generateHighQualityLinkPreview: true,
    // ✅ These options prevent history sync
    syncFullHistory: false,           // Don't sync full message history
    markOnlineOnConnect: false,       // Don't show as "online" when connecting
    shouldSyncHistoryMessage: () => false,// Disable history message sync
    keepAliveIntervalMs: 30000 
    });
    console.log('✅ WhatsApp client initialized');
    

  this.bindEvents();
  this.msg_p=new Message_processing(this.sock)
  this.groupmanager=new GroupManager(this.sock);
   
    return this.sock;
  }
  
  public async GracefulDisconnect()
  {
    
    if(!this.sock ) 
    {
      console.log("socket tries to disconnect when there was no socket ")
      return
    }
   
    try {
    // Tell the current socket to stop completely
    this.sock?.ev.removeAllListeners('connection.update');
    this.sock?.ev.removeAllListeners('creds.update');
    this.sock?.ws.close(); 
  } catch (e) {
    // Ignore errors if it's already dead
  }
  }

  private bindEvents(): void {
      this.sock.ev.on('creds.update', this.saveCreds);
    this.sock.ev.on("connection.update",this.handleConnectionUpdate.bind(this))

    // Baileys does not ack <status> stanzas itself; unacked ones get re-sent by WA.
    this.sock.ws.on('CB:status', async (node: BinaryNode) => {
      const attrs: Record<string, string> = {
        id: node.attrs.id,
        to: node.attrs.from,
        class: 'status',
      };
      if (node.attrs.type) attrs.type = node.attrs.type;
      if (node.attrs.participant) attrs.participant = node.attrs.participant;
      if (node.attrs.recipient) attrs.recipient = node.attrs.recipient;
      try {
        await this.sock.sendNode({ tag: 'ack', attrs });
        console.log('ACK status', node.attrs.id);
      } catch (e) {
        console.error('status ack failed', e);
      }
    });
  }


  private async handleCredsUpdate(): Promise<void> {
    if (this.saveCreds) await this.saveCreds();
  }

  private async handleConnectionUpdate(update: BaileysEventMap['connection.update']): Promise<void> {
    const { connection, lastDisconnect, qr } = update;
  
     if (connection === 'open') {
        console.log('✅ Connected to WhatsApp Web');
        this.reconnectries=0;
        

       if (this.groupmanager)
       {
         wscontainer.groupManager = this.groupmanager;
         setTimeout(() => {
        this.groupmanager?.fetchAllGroups().catch(e => {
          console.error('Background fetch failed:', e?.message);
        });
      }, 3000);

       }
       else {
      console.log("groupmanager dismounted");
       }

       
        wscontainer.sock=this.sock;
        if(this.groupmanager){
        wscontainer.groupManager=this.groupmanager;
        
        this.sock.ev.on('messages.upsert', this.handleMessagesUpsert.bind(this));
      }
      else{
        console.log("groupmanager dismounted")
      }      
        
      }
 if (qr) {
      console.log('QR code received, saving to qr.png...');
      await QRCode.toFile('/tmp/qr.png', qr);
    }
    if (connection === 'close')
       {
      const reason = (lastDisconnect?.error as Boom)?.output?.statusCode;
       console.warn('❌ Connection closed:', {
                reason,
                timestamp: new Date().toISOString(),
                error: lastDisconnect?.error
            });
       
       if (this.isReconnecting) {
           console.log('⏭️ Reconnection already in progress, skipping...');
           return;
       }
       

        // ✅ Handle different disconnect reasons
            if (reason === DisconnectReason.loggedOut) {
                console.warn('🚪 Logged out - delete auth_info folder and restart server');
                this.isReconnecting = false;
                return;
            }

      if (reason === DisconnectReason.restartRequired) {
        console.warn('🔄 Restart required - reconnecting in 2 seconds...');
          setTimeout(() => this.reconnect(), 2000);
          return
      } 

      if (reason === 428) { // Connection closed
                console.warn('📡 Connection closed by server - reconnecting in 5 seconds...');
                setTimeout(() => this.reconnect(), 5000);
                return;
          }
       
       if (reason === DisconnectReason.connectionLost) {
            console.warn('📡 Connection lost - reconnecting in 5 seconds...');
            setTimeout(() => this.reconnect(), 5000);
            return;
        }
         if (reason === DisconnectReason.timedOut) {
                console.warn('⏱️ Connection timed out - reconnecting in 10 seconds...');
                setTimeout(() => this.reconnect(), 10000);
                return;
            }
            console.warn(`🔄 Unknown disconnect reason (${reason}) - reconnecting in 10 seconds...`);
            setTimeout(() => this.reconnect(), 10000);
    }
   
    
  }

  private async handleMessagesUpsert({ messages }: BaileysEventMap['messages.upsert']): Promise<void> {
    
    const msg = messages[0];
    
    if (!msg.key.fromMe && this.msg_p) {
      
      this.messageQueue.push(msg)
      this.processQueue()
    }
  }
  private async processQueue():Promise<void>{
    
    if(this.isProcessingQueue) return;
    this.isProcessingQueue=true;

    while(this.messageQueue.length>0)
    {
     try{
       const popmsg=this.messageQueue.shift();
       await  this.msg_p?.messageparser(popmsg)
  
    }
      catch(e)
      {
           console.error('Error processing message:', e);
           await this.sleep(5000);
      }
    }

    this.isProcessingQueue=false;

  }


  private async reconnect(): Promise<void> {
    if (this.isReconnecting) return;
  this.isReconnecting = true;

  console.log('🔄 Cleaning up old connection...');
  try {
    // Tell the current socket to stop completely
    this.sock?.ev.removeAllListeners('connection.update');
    this.sock?.ev.removeAllListeners('creds.update');
    this.sock?.ws.close(); 
  } catch (e) {
    // Ignore errors if it's already dead
  }
  this.groupmanager?.abort();
   setTimeout(async () => {
    this.isReconnecting = false;
    await this.initialize();
  }, 5000);
  }

  public   is_connected():boolean{

    try{
      return !!this.sock?.ws?.isOpen;
    }
    catch(err)
    {
      return false;
    }

  }
  
  private sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
  }

}
